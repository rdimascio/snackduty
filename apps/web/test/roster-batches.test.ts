import type { BatchStatement, SqlDatabase } from "@lesto/db";
import { createApp } from "@lesto/kernel";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { batchInterference } from "./support/batch-interference";
import { D1_BOUND_PARAMETER_LIMIT, d1ParameterLimit } from "./support/d1-parameter-limit";

process.env.LESTO_DB = ":memory:";
process.env.SNACKDAY_DEV_SIGN_IN = "true";

const NOW = Date.parse("2029-01-10T12:00:00.000Z");

/** Every statement of every batch the app sends, so a test can read their bound parameters. */
const sentBatches: (readonly BatchStatement[])[] = [];

function recordingBatches(sql: SqlDatabase): SqlDatabase {
  return {
    ...(sql.dialect === undefined ? {} : { dialect: sql.dialect }),
    exec: (text) => sql.exec(text),
    prepare: (text) => sql.prepare(text),
    transaction: (fn) => sql.transaction(fn),
    batch: (statements) => {
      sentBatches.push(statements);
      return sql.batch(statements);
    },
  };
}

let interference: ReturnType<typeof batchInterference> | undefined;
const [
  { default: config, services },
  { DEV_PERSONAS, ensureDevelopmentPersona },
  importLimits,
  { storedGuardianNameKey },
] = await Promise.all([
  import("./support/application").then((module) =>
    module.testApplication(() => NOW, {
      wrapSql: (sql) => {
        interference = batchInterference(recordingBatches(d1ParameterLimit(sql)));
        return interference.sql;
      },
    }),
  ),
  import("../app/lib/server/identity"),
  import("../app/lib/server/roster-import"),
  import("../app/lib/server/people-identity"),
]);
if (interference === undefined) throw new Error("The batch interference wrapper is not installed.");
const between = interference;

const app = await createApp(config);

const ADULT_ID = DEV_PERSONAS["second-adult"].personId;
const ORGANIZATION_ID = "org_snackday";
const GUARDED_BATCH = "batch_guard";
/**
 * 200 children and 800 guardians: 50 people inserts (20 rows each), 13
 * participant inserts (16), 20 membership inserts (10), 73 guardian link
 * inserts (11), and the guard.
 */
const MAX_IMPORT_STATEMENTS = 157;

async function clearState() {
  between.reset();
  sentBatches.length = 0;
  await config.db.exec(
    "DELETE FROM event_creation_receipts; DELETE FROM lesto_jobs; DELETE FROM invitation_delivery_outbox; DELETE FROM duty_slots; DELETE FROM event_attendance; DELETE FROM calendar_feed_tokens; DELETE FROM event_occurrences; DELETE FROM event_series; DELETE FROM adult_memberships; DELETE FROM invitations; DELETE FROM guardian_relationships; DELETE FROM memberships; DELETE FROM participants; DELETE FROM seasons; DELETE FROM teams; DELETE FROM lesto_sessions; DELETE FROM lesto_rate_limits; DELETE FROM accounts; DELETE FROM people;",
  );
  await config.db
    .prepare("UPDATE organizations SET status = 'active' WHERE id = ?")
    .run([ORGANIZATION_ID]);
}

beforeEach(clearState);
afterAll(clearState);

/** Every row that names the child, deleted in foreign-key order as a child erase leaves it. */
async function eraseChildRows(sql: SqlDatabase, participantId: string): Promise<void> {
  const child = (await sql
    .prepare("SELECT person_id FROM participants WHERE id = ?")
    .get([participantId])) as { person_id: string };
  for (const statement of [
    "DELETE FROM invitation_delivery_outbox WHERE invitation_id IN (SELECT id FROM invitations WHERE participant_id = ?)",
    "DELETE FROM invitations WHERE participant_id = ?",
    "DELETE FROM memberships WHERE member_participant_id = ?",
    "DELETE FROM guardian_relationships WHERE participant_id = ?",
    "DELETE FROM participants WHERE id = ?",
  ]) {
    await sql.prepare(statement).run([participantId]);
  }
  await sql.prepare("DELETE FROM people WHERE id = ?").run([child.person_id]);
}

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

function post(path: string, cookie: string, body?: unknown) {
  return app.handle("POST", path, {
    headers: { ...sameOrigin, cookie },
    ...(body === undefined ? {} : { body }),
  });
}

interface Fixture {
  ownerCookie: string;
  coachCookie: string;
  teamId: string;
  seasonId: string;
  seasonPath: string;
}

/** The `default` owner's team and season, with `second-adult` joined as a coach. */
async function buildFixture(): Promise<Fixture> {
  const ownerCookie = await signIn();
  const team = await post("/api/teams", ownerCookie, { name: "Roster Falcons" });
  expect(team.status).toBe(201);
  const teamId = (json(team) as { team: { id: string } }).team.id;

  const season = await post(`/api/teams/${teamId}/seasons`, ownerCookie, {
    label: "2029",
    startDate: "2029-01-01",
    endDate: "2029-12-31",
    timeZone: "UTC",
  });
  expect(season.status).toBe(201);
  const seasonId = (json(season) as { season: { id: string } }).season.id;

  await ensureDevelopmentPersona(services.db, "second-adult");
  const invitation = await post(`/api/teams/${teamId}/invitations`, ownerCookie, {
    invitedRole: "adult",
    inviteeLabel: "Second adult",
    recipientBinding: { kind: "confirmed_person", personId: ADULT_ID },
  });
  expect(invitation.status).toBe(201);
  const token =
    (json(invitation) as { invitation: { inviteUrl: string } }).invitation.inviteUrl.split(
      "#",
    )[1] ?? "";
  const coachCookie = await signIn("second-adult");
  expect((await post("/api/invitations/accept", coachCookie, { token })).status).toBe(200);
  await config.db
    .prepare("UPDATE adult_memberships SET role = 'coach' WHERE person_id = ?")
    .run([ADULT_ID]);

  return {
    ownerCookie,
    coachCookie,
    teamId,
    seasonId,
    seasonPath: `/api/teams/${teamId}/seasons/${seasonId}`,
  };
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
const downgradeCoach = run("UPDATE adult_memberships SET role = 'adult' WHERE person_id = ?", [
  ADULT_ID,
]);

const rosteredChildren = () => count("memberships", "member_kind = 'participant'");

const child = { displayName: "Batch Kid", birthDate: "2020-04-05" };
const guardian = { displayName: "Batch Guardian", relationship: "parent" };

async function addChild(fixture: Fixture, cookie = fixture.ownerCookie) {
  const response = await post(`${fixture.seasonPath}/participants`, cookie, child);
  expect(response.status).toBe(201);
  return (json(response) as { participant: { participantId: string } }).participant.participantId;
}

describe("add child on one guarded batch", () => {
  it("writes no child when the coach is downgraded before the batch", async () => {
    const fixture = await buildFixture();
    const peopleBefore = await count("people");

    between.beforeNextBatch(GUARDED_BATCH, downgradeCoach);
    const response = await post(`${fixture.seasonPath}/participants`, fixture.coachCookie, child);

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(404);
    expect(json(response)).toEqual({ error: "team not found" });
    expect(await rosteredChildren()).toBe(0);
    expect(await count("participants")).toBe(0);
    expect(await count("people")).toBe(peopleBefore);
  });

  it("writes no child when the organization is archived before the batch", async () => {
    const fixture = await buildFixture();

    between.beforeNextBatch(GUARDED_BATCH, archiveOrganization);
    const response = await post(`${fixture.seasonPath}/participants`, fixture.ownerCookie, child);

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(404);
    expect(json(response)).toEqual({ error: "team not found" });
    expect(await rosteredChildren()).toBe(0);
  });

  it("rosters one child and answers the other add of the same child 409", async () => {
    const fixture = await buildFixture();
    let winner: { status: number; body: string } | undefined;
    between.beforeNextBatch(GUARDED_BATCH, async () => {
      winner = await post(`${fixture.seasonPath}/participants`, fixture.coachCookie, child);
    });

    const loser = await post(`${fixture.seasonPath}/participants`, fixture.ownerCookie, child);

    expect(between.firedCount()).toBe(1);
    expect(winner?.status).toBe(201);
    expect(loser.status).toBe(409);
    expect(json(loser)).toEqual({ error: "participant already rostered" });
    expect(await rosteredChildren()).toBe(1);
    expect(await count("participants")).toBe(1);
  });
});

describe("attach guardian on one guarded batch", () => {
  const attach = (cookie: string, participantId: string) =>
    post(`/api/participants/${participantId}/guardians`, cookie, guardian);

  it("writes no guardian when the coach is downgraded before the batch", async () => {
    const fixture = await buildFixture();
    const participantId = await addChild(fixture);
    const peopleBefore = await count("people");

    between.beforeNextBatch(GUARDED_BATCH, downgradeCoach);
    const response = await attach(fixture.coachCookie, participantId);

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(404);
    expect(json(response)).toEqual({ error: "participant not found" });
    expect(await count("guardian_relationships")).toBe(0);
    expect(await count("people")).toBe(peopleBefore);
  });

  it("writes no guardian when the organization is archived before the batch", async () => {
    const fixture = await buildFixture();
    const participantId = await addChild(fixture);

    between.beforeNextBatch(GUARDED_BATCH, archiveOrganization);
    const response = await attach(fixture.ownerCookie, participantId);

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(404);
    expect(json(response)).toEqual({ error: "participant not found" });
    expect(await count("guardian_relationships")).toBe(0);
  });

  it("writes one link when the same guardian is attached before the batch", async () => {
    const fixture = await buildFixture();
    const participantId = await addChild(fixture);
    let winner: { status: number; body: string } | undefined;
    between.beforeNextBatch(GUARDED_BATCH, async () => {
      winner = await attach(fixture.coachCookie, participantId);
    });

    const loser = await attach(fixture.ownerCookie, participantId);

    expect(between.firedCount()).toBe(1);
    expect(winner?.status).toBe(201);
    expect(loser.status).toBe(409);
    expect(json(loser)).toEqual({ error: "guardian already attached" });
    expect(await count("guardian_relationships", "participant_id = ?", [participantId])).toBe(1);
  });

  it("answers 409 when a new account-bound link of the same name lands before the batch (link count)", async () => {
    const fixture = await buildFixture();
    const participantId = await addChild(fixture);
    const stamp = new Date(NOW).toISOString();

    between.beforeNextBatch(GUARDED_BATCH, async (sql) => {
      await sql
        .prepare(
          "INSERT INTO people (id, display_name, status, created_at, updated_at) VALUES ('person_bound_guardian', ?, 'active', ?, ?)",
        )
        .run([guardian.displayName, stamp, stamp]);
      await sql
        .prepare(
          "INSERT INTO guardian_relationships (id, guardian_person_id, participant_id, relationship, status, permissions, created_at, updated_at, guardian_name_key) VALUES ('guardian_relationship_bound', 'person_bound_guardian', ?, ?, 'active', '[\"participant.read\"]', ?, ?, NULL)",
        )
        .run([participantId, guardian.relationship, stamp, stamp]);
    });
    const response = await attach(fixture.ownerCookie, participantId);

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(409);
    expect(json(response)).toEqual({ error: "guardian already attached" });
    expect(await count("guardian_relationships", "participant_id = ?", [participantId])).toBe(1);
  });

  it("answers 409 when an invitation replaces a placeholder link in place before the batch (link identity)", async () => {
    const fixture = await buildFixture();
    const participantId = await addChild(fixture);
    const placeholder = await post(
      `/api/participants/${participantId}/guardians`,
      fixture.ownerCookie,
      {
        displayName: "Placeholder Parent",
        relationship: guardian.relationship,
      },
    );
    expect(placeholder.status).toBe(201);
    const placeholderId = (json(placeholder) as { guardian: { guardianId: string } }).guardian
      .guardianId;
    const stamp = new Date(NOW).toISOString();

    between.beforeNextBatch(GUARDED_BATCH, async (sql) => {
      await sql
        .prepare(
          "INSERT INTO people (id, display_name, status, created_at, updated_at) VALUES ('person_bound_guardian', ?, 'active', ?, ?)",
        )
        .run([guardian.displayName, stamp, stamp]);
      await sql
        .prepare(
          "UPDATE guardian_relationships SET guardian_person_id = 'person_bound_guardian', guardian_name_key = NULL WHERE id = ?",
        )
        .run([placeholderId]);
    });
    const response = await attach(fixture.ownerCookie, participantId);

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(409);
    expect(json(response)).toEqual({ error: "guardian already attached" });
    expect(
      await count("guardian_relationships", "participant_id = ? AND status = 'active'", [
        participantId,
      ]),
    ).toBe(1);
  });

  it("answers 409 when a link's stored key takes the new guardian's key before the batch (unique index)", async () => {
    const fixture = await buildFixture();
    const participantId = await addChild(fixture);
    const other = await post(`/api/participants/${participantId}/guardians`, fixture.ownerCookie, {
      displayName: "Other Parent",
      relationship: guardian.relationship,
    });
    expect(other.status).toBe(201);
    const otherId = (json(other) as { guardian: { guardianId: string } }).guardian.guardianId;
    const staleKey = await storedGuardianNameKey(guardian.displayName);

    between.beforeNextBatch(
      GUARDED_BATCH,
      run("UPDATE guardian_relationships SET guardian_name_key = ? WHERE id = ?", [
        staleKey,
        otherId,
      ]),
    );
    const response = await attach(fixture.ownerCookie, participantId);

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(409);
    expect(json(response)).toEqual({ error: "guardian already attached" });
    expect(await count("guardian_relationships", "participant_id = ?", [participantId])).toBe(1);
  });

  it("answers the old 404 when the child is erased before the batch", async () => {
    const fixture = await buildFixture();
    const participantId = await addChild(fixture);

    between.beforeNextBatch(GUARDED_BATCH, (sql) => eraseChildRows(sql, participantId));
    const response = await attach(fixture.ownerCookie, participantId);

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(404);
    expect(json(response)).toEqual({ error: "participant not found" });
    expect(await count("guardian_relationships")).toBe(0);
    expect(await count("participants")).toBe(0);
  });
});

function manyRows(size: number, guardians: number) {
  return Array.from({ length: size }, (_, row) => ({
    displayName: `Import Kid ${row}`,
    guardians: Array.from({ length: guardians }, (_unused, slot) => ({
      displayName: `Import Guardian ${row} ${slot}`,
      relationship: "guardian",
    })),
  }));
}

describe("roster import on one guarded batch", () => {
  const importRows = (fixture: Fixture, rows: unknown[], cookie = fixture.ownerCookie) =>
    post(`${fixture.seasonPath}/roster/import`, cookie, { rows });

  it("writes nothing from a many-statement import when the coach is downgraded before the batch", async () => {
    const fixture = await buildFixture();
    const peopleBefore = await count("people");

    between.beforeNextBatch(GUARDED_BATCH, downgradeCoach);
    const response = await importRows(fixture, manyRows(40, 2), fixture.coachCookie);

    expect(between.firedCount()).toBe(1);
    expect(sentBatches.at(-1)?.length).toBeGreaterThan(5);
    expect(response.status).toBe(404);
    expect(json(response)).toEqual({ error: "team not found" });
    expect(await count("people")).toBe(peopleBefore);
    expect(await count("participants")).toBe(0);
    expect(await rosteredChildren()).toBe(0);
    expect(await count("guardian_relationships")).toBe(0);
  });

  it("writes nothing when the organization is archived before the batch", async () => {
    const fixture = await buildFixture();

    between.beforeNextBatch(GUARDED_BATCH, archiveOrganization);
    const response = await importRows(fixture, manyRows(3, 1));

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(404);
    expect(json(response)).toEqual({ error: "team not found" });
    expect(await count("participants")).toBe(0);
  });

  it("gives a row the duplicate_in_roster verdict when an add of that child lands before the batch", async () => {
    const fixture = await buildFixture();
    between.beforeNextBatch(GUARDED_BATCH, async () => {
      await addChild(fixture, fixture.coachCookie);
    });

    const response = await importRows(fixture, [
      { ...child, guardians: [guardian] },
      { displayName: "Other Import Kid", guardians: [] },
    ]);

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(201);
    expect(json(response)).toMatchObject({
      summary: { requested: 2, created: 1, skipped: 1 },
      rows: [
        { index: 0, outcome: "duplicate_in_roster" },
        { index: 1, outcome: "created" },
      ],
    });
    expect(await rosteredChildren()).toBe(2);
    expect(await count("guardian_relationships")).toBe(0);
  });

  it("answers the coded 409 and writes nothing when every attempt loses a key race", async () => {
    const fixture = await buildFixture();
    const racing = [0, 1, 2].map((row) => ({ displayName: `Racing Kid ${row}` }));
    const addBeforeBatch = (row: number) => {
      between.beforeNextBatch(GUARDED_BATCH, async () => {
        const added = await post(
          `${fixture.seasonPath}/participants`,
          fixture.coachCookie,
          racing[row],
        );
        expect(added.status).toBe(201);
        if (racing[row + 1] !== undefined) addBeforeBatch(row + 1);
      });
    };
    addBeforeBatch(0);

    const response = await importRows(
      fixture,
      racing.map((row) => ({ ...row, guardians: [guardian] })),
    );

    expect(between.firedCount()).toBe(racing.length);
    expect(response.status).toBe(409);
    expect(json(response)).toEqual({
      error: "The roster changed during this import. Preview the file again.",
      code: "roster_changed",
    });
    expect(await rosteredChildren()).toBe(racing.length);
    expect(await count("guardian_relationships")).toBe(0);
  });

  it("keeps every statement of a maximum-size import within D1's bound parameter limit", async () => {
    const fixture = await buildFixture();
    const rows = manyRows(importLimits.MAX_IMPORT_ROWS, importLimits.MAX_GUARDIANS_PER_ROW);
    sentBatches.length = 0;

    const response = await importRows(fixture, rows);

    expect(response.status).toBe(201);
    expect(json(response)).toMatchObject({
      summary: { requested: rows.length, created: rows.length, skipped: 0 },
    });
    const importBatch = sentBatches.find((statements) =>
      statements.some((statement) => statement.sql.includes(GUARDED_BATCH)),
    );
    const parameters = (importBatch ?? []).map((statement) => statement.params.length);
    expect(Math.max(...parameters)).toBeLessThanOrEqual(D1_BOUND_PARAMETER_LIMIT);
    expect(parameters).toHaveLength(MAX_IMPORT_STATEMENTS);
    expect(await rosteredChildren()).toBe(rows.length);
    expect(await count("guardian_relationships")).toBe(
      rows.length * importLimits.MAX_GUARDIANS_PER_ROW,
    );
  });

  it("reads the roster and previews again within D1's bound parameter limit after a maximum-size import", async () => {
    const fixture = await buildFixture();
    const rows = manyRows(importLimits.MAX_IMPORT_ROWS, importLimits.MAX_GUARDIANS_PER_ROW);
    expect((await importRows(fixture, rows)).status).toBe(201);

    const roster = await app.handle("GET", `${fixture.seasonPath}/roster`, {
      headers: { ...sameOrigin, cookie: fixture.ownerCookie },
    });
    expect(roster.status).toBe(200);
    const entries = (json(roster) as { roster: { guardians: unknown[] }[] }).roster;
    expect(entries).toHaveLength(rows.length);
    expect(entries.flatMap((entry) => entry.guardians)).toHaveLength(
      rows.length * importLimits.MAX_GUARDIANS_PER_ROW,
    );

    const csv = `child_name,guardian1_name\n${rows
      .map((row) => `${row.displayName},Preview Guardian`)
      .join("\n")}\n`;
    const preview = await post(`${fixture.seasonPath}/roster/import/preview`, fixture.ownerCookie, {
      csv,
    });
    expect(preview.status).toBe(200);
    expect(json(preview)).toMatchObject({
      summary: { rows: rows.length, valid: 0, duplicateInRoster: rows.length },
    });
  });
});
