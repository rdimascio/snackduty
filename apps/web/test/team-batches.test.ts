import type { SqlDatabase } from "@lesto/db";
import { createApp } from "@lesto/kernel";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { batchInterference } from "./support/batch-interference";

process.env.LESTO_DB = ":memory:";
process.env.SNACKDAY_DEV_SIGN_IN = "true";

const NOW = Date.parse("2029-01-10T12:00:00.000Z");

let interference: ReturnType<typeof batchInterference> | undefined;
const [{ default: config, services }, { DEV_PERSONAS, ensureDevelopmentPersona }] =
  await Promise.all([
    import("./support/application").then((module) =>
      module.testApplication(() => NOW, {
        wrapSql: (sql) => {
          interference = batchInterference(sql);
          return interference.sql;
        },
      }),
    ),
    import("../app/lib/server/identity"),
  ]);
if (interference === undefined) throw new Error("The batch interference wrapper is not installed.");
const between = interference;

const app = await createApp(config);

const OWNER_ID = DEV_PERSONAS.default.personId;
const ADULT_ID = DEV_PERSONAS["second-adult"].personId;
const ORGANIZATION_ID = "org_snackday";
const GUARDED_BATCH = "batch_guard";

async function clearState() {
  between.reset();
  await config.db.exec(
    "DELETE FROM event_creation_receipts; DELETE FROM lesto_jobs; DELETE FROM invitation_delivery_outbox; DELETE FROM duty_slots; DELETE FROM event_attendance; DELETE FROM calendar_feed_tokens; DELETE FROM event_occurrences; DELETE FROM event_series; DELETE FROM adult_memberships; DELETE FROM invitations; DELETE FROM guardian_relationships; DELETE FROM memberships; DELETE FROM participants; DELETE FROM seasons; DELETE FROM teams; DELETE FROM lesto_sessions; DELETE FROM lesto_rate_limits; DELETE FROM accounts; DELETE FROM people;",
  );
  await config.db
    .prepare("UPDATE organizations SET status = 'active' WHERE id = ?")
    .run([ORGANIZATION_ID]);
}

beforeEach(clearState);
afterAll(clearState);

function json(response: { body: string }): unknown {
  return JSON.parse(response.body);
}

function header(response: { headers: Record<string, string | string[]> }, name: string): string {
  const value = Object.entries(response.headers).find(([key]) => key.toLowerCase() === name)?.[1];
  return Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
}

const sameOrigin = { "sec-fetch-site": "same-origin" };

async function signIn(persona?: "second-adult"): Promise<string> {
  const response = await app.handle("POST", "/api/dev/sign-in", {
    headers: sameOrigin,
    ...(persona === undefined ? {} : { body: { persona } }),
  });
  expect(response.status).toBe(200);
  return header(response, "set-cookie").split(";", 1)[0] ?? "";
}

interface Fixture {
  ownerCookie: string;
  adultCookie: string;
  teamId: string;
  seasonId: string;
}

/** The `default` owner's team and season, with `second-adult` joined as a plain adult. */
async function buildFixture(): Promise<Fixture> {
  const ownerCookie = await signIn();
  const team = await app.handle("POST", "/api/teams", {
    headers: { ...sameOrigin, cookie: ownerCookie },
    body: { name: "Batch Falcons" },
  });
  expect(team.status).toBe(201);
  const teamId = (json(team) as { team: { id: string } }).team.id;

  const season = await app.handle("POST", `/api/teams/${teamId}/seasons`, {
    headers: { ...sameOrigin, cookie: ownerCookie },
    body: { label: "2029", startDate: "2029-01-01", endDate: "2029-12-31", timeZone: "UTC" },
  });
  expect(season.status).toBe(201);
  const seasonId = (json(season) as { season: { id: string } }).season.id;

  await ensureDevelopmentPersona(services.db, "second-adult");
  const invitation = await app.handle("POST", `/api/teams/${teamId}/invitations`, {
    headers: { ...sameOrigin, cookie: ownerCookie },
    body: {
      invitedRole: "adult",
      inviteeLabel: "Second adult",
      recipientBinding: { kind: "confirmed_person", personId: ADULT_ID },
    },
  });
  expect(invitation.status).toBe(201);
  const token =
    (json(invitation) as { invitation: { inviteUrl: string } }).invitation.inviteUrl.split(
      "#",
    )[1] ?? "";
  const adultCookie = await signIn("second-adult");
  const accepted = await app.handle("POST", "/api/invitations/accept", {
    headers: { ...sameOrigin, cookie: adultCookie },
    body: { token },
  });
  expect(accepted.status).toBe(200);

  return { ownerCookie, adultCookie, teamId, seasonId };
}

async function makeAdultCoach() {
  await config.db
    .prepare("UPDATE adult_memberships SET role = 'coach' WHERE person_id = ?")
    .run([ADULT_ID]);
}

async function count(table: string, where = "1 = 1", params: unknown[] = []) {
  const row = (await config.db
    .prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE ${where}`)
    .get(params)) as { count: number };
  return row.count;
}

function run(statement: string, params: unknown[] = []) {
  return async (sql: SqlDatabase) => {
    await sql.prepare(statement).run(params);
  };
}

const archiveOrganization = run("UPDATE organizations SET status = 'archived' WHERE id = ?", [
  ORGANIZATION_ID,
]);
const downgradeAdult = run("UPDATE adult_memberships SET role = 'adult' WHERE person_id = ?", [
  ADULT_ID,
]);
const revokeAdultMembership = run(
  "UPDATE adult_memberships SET status = 'revoked' WHERE person_id = ?",
  [ADULT_ID],
);

function post(path: string, cookie: string, body?: unknown) {
  return app.handle("POST", path, {
    headers: { ...sameOrigin, cookie },
    ...(body === undefined ? {} : { body }),
  });
}

describe("team creation on one guarded batch", () => {
  it("writes no team when the organization is archived before the batch", async () => {
    const cookie = await signIn();

    between.beforeNextBatch(GUARDED_BATCH, archiveOrganization);
    const response = await post("/api/teams", cookie, { name: "Late Falcons" });

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(404);
    expect(json(response)).toEqual({ error: "organization not found" });
    expect(await count("teams")).toBe(0);
  });

  it("writes no team when the account is disabled before the batch", async () => {
    const cookie = await signIn();

    between.beforeNextBatch(
      GUARDED_BATCH,
      run("UPDATE accounts SET status = 'disabled' WHERE person_id = ?", [OWNER_ID]),
    );
    const response = await post("/api/teams", cookie, { name: "Late Falcons" });

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(401);
    expect(json(response)).toEqual({ error: "authentication required" });
    expect(await count("teams")).toBe(0);
  });

  it("gives a new team the request organization", async () => {
    const cookie = await signIn();

    const response = await post("/api/teams", cookie, { name: "Falcons" });

    expect(response.status).toBe(201);
    const { team } = json(response) as { team: { id: string } };
    expect(
      await config.db.prepare("SELECT organization_id FROM teams WHERE id = ?").get([team.id]),
    ).toEqual({ organization_id: ORGANIZATION_ID });
  });
});

describe("season creation on one guarded batch", () => {
  it("writes no season when the coach is downgraded before the batch", async () => {
    const fixture = await buildFixture();
    await makeAdultCoach();

    between.beforeNextBatch(GUARDED_BATCH, downgradeAdult);
    const response = await post(`/api/teams/${fixture.teamId}/seasons`, fixture.adultCookie, {
      label: "2030",
      startDate: "2030-01-01",
      endDate: "2030-12-31",
      timeZone: "UTC",
    });

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(404);
    expect(json(response)).toEqual({ error: "team not found" });
    expect(await count("seasons")).toBe(1);
  });
});

describe("season lesson age band on one guarded batch", () => {
  function setBand(fixture: Fixture) {
    return app.handle(
      "PUT",
      `/api/teams/${fixture.teamId}/seasons/${fixture.seasonId}/lesson-age-band`,
      {
        headers: { ...sameOrigin, cookie: fixture.ownerCookie },
        body: { lessonAgeBand: { min: 8, max: 12 } },
      },
    );
  }

  const storedBand = (seasonId: string) =>
    config.db.prepare("SELECT lesson_age_band FROM seasons WHERE id = ?").get([seasonId]);

  it("stores and answers the band", async () => {
    const fixture = await buildFixture();

    const response = await setBand(fixture);

    expect(response.status).toBe(200);
    expect(json(response)).toMatchObject({
      season: { id: fixture.seasonId, lessonAgeBand: { min: 8, max: 12 } },
    });
    expect(await storedBand(fixture.seasonId)).toEqual({
      lesson_age_band: JSON.stringify({ min: 8, max: 12 }),
    });
  });

  it("writes nothing when the organization is archived before the batch", async () => {
    const fixture = await buildFixture();

    between.beforeNextBatch(GUARDED_BATCH, archiveOrganization);
    const response = await setBand(fixture);

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(404);
    expect(json(response)).toEqual({ error: "team not found" });
    expect(await storedBand(fixture.seasonId)).toEqual({ lesson_age_band: null });
  });

  it("answers the old season 404 when the season is archived before the batch", async () => {
    const fixture = await buildFixture();

    between.beforeNextBatch(
      GUARDED_BATCH,
      run("UPDATE seasons SET status = 'archived' WHERE id = ?", [fixture.seasonId]),
    );
    const response = await setBand(fixture);

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(404);
    expect(json(response)).toEqual({ error: "season not found" });
    expect(await storedBand(fixture.seasonId)).toEqual({ lesson_age_band: null });
  });
});

describe("co-coach role changes on one guarded batch", () => {
  const grant = (fixture: Fixture) =>
    post(
      `/api/teams/${fixture.teamId}/adult-members/${ADULT_ID}/co-coach/grant`,
      fixture.ownerCookie,
    );
  const revoke = (fixture: Fixture) =>
    post(
      `/api/teams/${fixture.teamId}/adult-members/${ADULT_ID}/co-coach/revoke`,
      fixture.ownerCookie,
    );
  const adultRoles = () =>
    config.db
      .prepare("SELECT role, status FROM adult_memberships WHERE person_id = ?")
      .all([ADULT_ID]);

  it("grants and revokes the coach role", async () => {
    const fixture = await buildFixture();

    expect((await grant(fixture)).status).toBe(200);
    expect(await adultRoles()).toEqual([{ role: "coach", status: "active" }]);
    expect((await revoke(fixture)).status).toBe(200);
    expect(await adultRoles()).toEqual([{ role: "adult", status: "active" }]);
  });

  it("changes no role when the organization is archived before the batch", async () => {
    const fixture = await buildFixture();

    between.beforeNextBatch(GUARDED_BATCH, archiveOrganization);
    const response = await grant(fixture);

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(404);
    expect(json(response)).toEqual({ error: "team not found" });
    expect(await adultRoles()).toEqual([{ role: "adult", status: "active" }]);
  });

  it("answers the old member 404 when the membership is revoked before the batch", async () => {
    const fixture = await buildFixture();

    between.beforeNextBatch(GUARDED_BATCH, revokeAdultMembership);
    const response = await grant(fixture);

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(404);
    expect(json(response)).toEqual({ error: "adult team member not found" });
    expect(await adultRoles()).toEqual([{ role: "adult", status: "revoked" }]);
  });

  it("answers the old member 404 when the member's account is disabled before a grant", async () => {
    const fixture = await buildFixture();

    between.beforeNextBatch(
      GUARDED_BATCH,
      run("UPDATE accounts SET status = 'disabled' WHERE person_id = ?", [ADULT_ID]),
    );
    const response = await grant(fixture);

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(404);
    expect(json(response)).toEqual({ error: "adult team member not found" });
    expect(await adultRoles()).toEqual([{ role: "adult", status: "active" }]);
  });

  it("answers the old owner 409 when a second active owner row appears before the batch", async () => {
    const fixture = await buildFixture();

    between.beforeNextBatch(
      GUARDED_BATCH,
      run(
        "INSERT INTO adult_memberships (id, team_id, person_id, role, status, created_at, updated_at) VALUES ('adult_membership_second_owner', ?, ?, 'owner', 'active', ?, ?)",
        [fixture.teamId, ADULT_ID, new Date(NOW).toISOString(), new Date(NOW).toISOString()],
      ),
    );
    const response = await grant(fixture);

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(409);
    expect(json(response)).toEqual({ error: "team owner role cannot change" });
    expect(await adultRoles()).toEqual(
      expect.arrayContaining([
        { role: "adult", status: "active" },
        { role: "owner", status: "active" },
      ]),
    );
    expect(await adultRoles()).toHaveLength(2);
  });

  it("answers the old owner 409 when the member becomes an owner before the batch", async () => {
    const fixture = await buildFixture();

    between.beforeNextBatch(
      GUARDED_BATCH,
      run("UPDATE adult_memberships SET role = 'owner' WHERE person_id = ?", [ADULT_ID]),
    );
    const response = await revoke(fixture);

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(409);
    expect(json(response)).toEqual({ error: "team owner role cannot change" });
    expect(await adultRoles()).toEqual([{ role: "owner", status: "active" }]);
  });
});

describe("calendar feeds on one guarded batch", () => {
  const mint = (fixture: Fixture) =>
    post(`/api/teams/${fixture.teamId}/calendar-feed`, fixture.adultCookie);
  const revokeFeed = (fixture: Fixture) =>
    post(`/api/teams/${fixture.teamId}/calendar-feed/revoke`, fixture.adultCookie);
  const feedUrl = (response: { body: string }) =>
    (json(response) as { feed: { url: string } }).feed.url;
  const activeFeeds = () => count("calendar_feed_tokens", "status = 'active'");
  const serves = async (url: string) => (await app.handle("GET", url)).status;

  it("mints, rotates and revokes one feed", async () => {
    const fixture = await buildFixture();

    const first = await mint(fixture);
    const second = await mint(fixture);
    expect([first.status, second.status]).toEqual([201, 200]);
    expect(await activeFeeds()).toBe(1);
    expect(await serves(feedUrl(first))).toBe(404);
    expect(await serves(feedUrl(second))).toBe(200);

    const revoked = await revokeFeed(fixture);
    expect(revoked.status).toBe(200);
    expect(json(revoked)).toEqual({ feed: { status: "revoked" } });
    expect(await activeFeeds()).toBe(0);
    expect(await serves(feedUrl(second))).toBe(404);
  });

  it("writes no feed when the membership is revoked before the batch", async () => {
    const fixture = await buildFixture();

    between.beforeNextBatch(GUARDED_BATCH, revokeAdultMembership);
    const response = await mint(fixture);

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(404);
    expect(json(response)).toEqual({ error: "team not found" });
    expect(await count("calendar_feed_tokens")).toBe(0);
  });

  it("keeps one live feed when a second mint lands before the batch", async () => {
    const fixture = await buildFixture();
    let winner: { status: number; body: string } | undefined;
    between.beforeNextBatch(GUARDED_BATCH, async () => {
      winner = await mint(fixture);
    });

    const loser = await mint(fixture);

    expect(between.firedCount()).toBe(1);
    expect(winner?.status).toBe(201);
    expect(loser.status).toBe(200);
    expect(await activeFeeds()).toBe(1);
    expect(await serves(feedUrl(winner ?? { body: "{}" }))).toBe(404);
    expect(await serves(feedUrl(loser))).toBe(200);
  });

  it("mints a new feed when a revoke lands before a rotation's batch", async () => {
    const fixture = await buildFixture();
    expect((await mint(fixture)).status).toBe(201);

    between.beforeNextBatch(GUARDED_BATCH, async () => {
      expect((await revokeFeed(fixture)).status).toBe(200);
    });
    const rotated = await mint(fixture);

    expect(between.firedCount()).toBe(1);
    expect(rotated.status).toBe(201);
    expect(await activeFeeds()).toBe(1);
    expect(await serves(feedUrl(rotated))).toBe(200);
  });

  it("revokes nothing when the organization is archived before the batch", async () => {
    const fixture = await buildFixture();
    expect((await mint(fixture)).status).toBe(201);

    between.beforeNextBatch(GUARDED_BATCH, archiveOrganization);
    const response = await revokeFeed(fixture);

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(404);
    expect(json(response)).toEqual({ error: "team not found" });
    expect(await activeFeeds()).toBe(1);
  });
});
