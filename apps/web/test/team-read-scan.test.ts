import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { scanTeamReads, staleTeamReadAllowlist, unscopedTeamReads } from "./support/team-read-scan";
import type { TeamReadAllowlist, TeamReadSite } from "./support/team-read-scan";

const APP_DIR = fileURLToPath(new URL("../app", import.meta.url));
const SOURCE_FILE = /\.tsx?$/u;
const TEST_FILE = /\.test\.tsx?$/u;

/** One entry per `.from(teams)` read that is truly cross-organization: `file#enclosing function` to why. */
const CROSS_ORGANIZATION_READS: TeamReadAllowlist = {
  "lib/server/erasure.ts#soleOwnedTeams":
    "account erasure is global: one person can own teams in several organizations",
  "lib/server/invitation-outbox.ts#outboxTeamScope":
    "the invitation outbox job runs with no request, so it reads the team's own organization",
};

async function appTeamReads(): Promise<TeamReadSite[]> {
  const entries = await readdir(APP_DIR, { recursive: true });
  const files = entries
    .filter((entry) => SOURCE_FILE.test(entry) && !TEST_FILE.test(entry))
    .toSorted();
  const sites: TeamReadSite[] = [];
  for (const entry of files) {
    const text = await readFile(join(APP_DIR, entry), "utf8");
    sites.push(
      ...scanTeamReads(relative(APP_DIR, join(APP_DIR, entry)).split(sep).join("/"), text),
    );
  }
  return sites;
}

describe("team reads in app/", () => {
  it("scopes every .from(teams) read to an organization, unless the read is allowlisted", async () => {
    expect(unscopedTeamReads(await appTeamReads(), CROSS_ORGANIZATION_READS)).toEqual([]);
  });

  it("keeps no stale allowlist entry", async () => {
    expect(staleTeamReadAllowlist(await appTeamReads(), CROSS_ORGANIZATION_READS)).toEqual([]);
  });

  it("finds the team reads it scans", async () => {
    expect((await appTeamReads()).length).toBeGreaterThan(
      Object.keys(CROSS_ORGANIZATION_READS).length,
    );
  });
});

const FIXTURE = "fixture.ts";

function fixtureFindings(body: string, allowlist: TeamReadAllowlist = {}): string[] {
  return unscopedTeamReads(
    scanTeamReads(FIXTURE, `async function site(db) {\n${body}\n}`),
    allowlist,
  );
}

const UNSCOPED = ["app/fixture.ts:2 unscoped team from in site"];

describe("the team read scanner on fixture source", () => {
  it("accepts a read whose where names the organization", () => {
    expect(
      fixtureFindings("await db.select().from(teams).where(eq(teams.organizationId, org)).get();"),
    ).toEqual([]);
    expect(
      fixtureFindings(
        "await db.select().from(teams).where(and(eq(teams.id, id), eq(teams.organizationId, org))).get();",
      ),
    ).toEqual([]);
    expect(
      fixtureFindings(
        "await db.select().from(teams).where(and(eq(teams.id, id), and(eq(teams.status, s), eq(teams.organizationId, org)))).all();",
      ),
    ).toEqual([]);
  });

  it("refuses a read with no where", () => {
    expect(fixtureFindings("await db.select().from(teams).all();")).toEqual(UNSCOPED);
  });

  it("refuses a read whose where leaves the organization out", () => {
    expect(fixtureFindings("await db.select().from(teams).where(eq(teams.id, id)).get();")).toEqual(
      UNSCOPED,
    );
  });

  it("refuses an organization filter inside or(), a comment or a string", () => {
    expect(
      fixtureFindings(
        "await db.select().from(teams).where(or(eq(teams.id, id), eq(teams.organizationId, org))).get();",
      ),
    ).toEqual(UNSCOPED);
    expect(
      fixtureFindings(
        "await db.select().from(teams).where(/* eq(teams.organizationId, org) */ eq(teams.id, id)).get();",
      ),
    ).toEqual(UNSCOPED);
    expect(
      fixtureFindings(
        'await db.select().from(teams).where(eq(teams.id, "teams.organizationId")).get();',
      ),
    ).toEqual(UNSCOPED);
  });

  it("refuses an organization column compared with something other than eq", () => {
    expect(
      fixtureFindings("await db.select().from(teams).where(ne(teams.organizationId, org)).get();"),
    ).toEqual(UNSCOPED);
  });

  it("refuses every join on teams, allowlisted or not", () => {
    const join =
      "await db.select().from(seasons).innerJoin(teams, on).where(eq(teams.organizationId, org)).get();";
    const findings = ["app/fixture.ts:2 unscoped team join in site"];
    expect(fixtureFindings(join)).toEqual(findings);
    expect(fixtureFindings(join, { "fixture.ts#site": "fixture reason" })).toEqual(findings);
  });

  it("allowlists an unscoped read by its enclosing function", () => {
    expect(
      fixtureFindings("await db.select().from(teams).all();", {
        "fixture.ts#site": "fixture reason",
      }),
    ).toEqual([]);
  });

  it("allowlists exactly one unscoped read per entry", () => {
    expect(
      fixtureFindings(
        "await db.select().from(teams).all();\nawait db.select().from(teams).where(eq(teams.id, id)).get();",
        { "fixture.ts#site": "fixture reason" },
      ),
    ).toEqual([
      "app/fixture.ts:2 unscoped team from in site",
      "app/fixture.ts:3 unscoped team from in site",
    ]);
  });

  it("flags an allowlist entry that matches no unscoped read", () => {
    const sites = scanTeamReads(
      FIXTURE,
      "async function site(db) {\nawait db.select().from(teams).where(eq(teams.organizationId, org)).get();\n}",
    );
    expect(staleTeamReadAllowlist(sites, { "fixture.ts#site": "fixture reason" })).toEqual([
      "fixture.ts#site",
    ]);
  });
});
