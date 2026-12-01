import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { SqlDatabase } from "@lesto/db";
import { createApp } from "@lesto/kernel";
import type { App } from "@lesto/kernel";
import { openSqlite } from "@lesto/runtime";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { seedEventIdStem } from "../app/dev/seed-event-ids";
import { DEV_SKILL_EVENTS_MAX_BATCH, registerDevSkillEventRoutes } from "../app/dev/skill-events";
import { staticLessonCatalog } from "../app/lessons/catalog";
import { parseReelEpisode } from "../app/lessons/reel-contract";
import { createApplication } from "../app/lib/server/composition";
import { DEV_PERSONAS, identityServices } from "../app/lib/server/identity";
import { aesGcmInvitationPayloadCipher } from "../app/lib/server/invitation-outbox";
import { devInviteDeliverer } from "../app/lib/server/invite-delivery";
import { D1_MAX_BOUND_PARAMETERS, playerIdFor } from "../app/skills/skill-events";
import { batchInterference } from "./support/batch-interference";

process.env.LESTO_DB = ":memory:";
process.env.SNACKDAY_DEV_SIGN_IN = "true";

const NOW = Date.UTC(2026, 9, 26, 19);
const DAY_MS = 24 * 60 * 60 * 1_000;
const clock = () => NOW;
const sameOrigin = { "sec-fetch-site": "same-origin" };
const GUARDED_BATCH = "batch_guard";
const ORGANIZATION_ID = "org_snackday";
const GUARDIAN_ID = DEV_PERSONAS["second-adult"].personId;
const AGE_BAND_WITHOUT_THE_EPISODE = JSON.stringify({ min: 10, max: 12 });

const parsedEpisode = parseReelEpisode(
  JSON.parse(
    readFileSync(
      join(import.meta.dirname, "../../../contracts/reel-episode-v0/run-to-first.v1.episode.json"),
      "utf8",
    ),
  ) as unknown,
);
if (!parsedEpisode.ok) throw new Error("Vendored manifest must parse.");
const episode = { lesson: parsedEpisode.value, quizSkills: parsedEpisode.quizSkills };
const [quizItem] = episode.lesson.quiz;
if (quizItem === undefined) throw new Error("The vendored lesson has no quiz.");

const { db: opened } = await openSqlite(":memory:");
const between = batchInterference(opened);
const batchParameterCounts: number[] = [];
const recorded: SqlDatabase = {
  ...between.sql,
  batch: (statements) => {
    batchParameterCounts.push(...statements.map((statement) => statement.params.length));
    return between.sql.batch(statements);
  },
};
const services = await identityServices(recorded, { mode: "development", clock });
const { config } = createApplication({
  sql: recorded,
  db: services.db,
  sessions: services.sessions,
  mode: "development",
  clock,
  developmentSignIn: true,
  inviteDelivery: devInviteDeliverer(),
  invitationCipher: aesGcmInvitationPayloadCipher(new Uint8Array(32).fill(7)),
  lessons: { enabled: true, catalog: staticLessonCatalog([episode]) },
});
const app: App = await createApp({
  ...config,
  app: registerDevSkillEventRoutes(config.app, {
    enabled: true,
    db: services.db,
    sessions: services.sessions,
    clock,
  }),
});

async function clearState() {
  between.reset();
  batchParameterCounts.length = 0;
  await opened.exec(
    "DELETE FROM skill_events; DELETE FROM lesson_answers; DELETE FROM lesto_jobs; DELETE FROM invitation_delivery_outbox; DELETE FROM adult_memberships; DELETE FROM invitations; DELETE FROM guardian_relationships; DELETE FROM memberships; DELETE FROM participants; DELETE FROM seasons; DELETE FROM teams; DELETE FROM lesto_sessions; DELETE FROM lesto_rate_limits; DELETE FROM accounts; DELETE FROM people;",
  );
  await opened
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

async function signIn(persona?: "second-adult"): Promise<string> {
  const response = await app.handle("POST", "/api/dev/sign-in", {
    headers: sameOrigin,
    ...(persona === undefined ? {} : { body: { persona } }),
  });
  expect(response.status).toBe(200);
  return header(response, "set-cookie").split(";", 1)[0] ?? "";
}

function post(cookie: string, path: string, body?: unknown) {
  return app.handle("POST", path, {
    headers: { ...sameOrigin, cookie },
    ...(body === undefined ? {} : { body }),
  });
}

interface Fixture {
  readonly guardianCookie: string;
  readonly teamId: string;
  readonly seasonId: string;
  readonly casey: string;
}

/** The `default` owner's team with one child, Casey, whose guardian is `second-adult`. */
async function guardianOfCasey(): Promise<Fixture> {
  const ownerCookie = await signIn();
  const team = await post(ownerCookie, "/api/teams", { name: "Coach Pitch Comets" });
  expect(team.status).toBe(201);
  const teamId = (json(team) as { team: { id: string } }).team.id;
  const season = await post(ownerCookie, `/api/teams/${teamId}/seasons`, {
    label: "Fall 2026",
    startDate: "2026-09-01",
    endDate: "2026-12-01",
    timeZone: "America/Los_Angeles",
  });
  expect(season.status).toBe(201);
  const seasonId = (json(season) as { season: { id: string } }).season.id;
  const child = await post(ownerCookie, `/api/teams/${teamId}/seasons/${seasonId}/participants`, {
    displayName: "Casey Kid",
    birthDate: "2020-04-09",
  });
  expect(child.status).toBe(201);
  const casey = (json(child) as { participant: { participantId: string } }).participant
    .participantId;

  const guardianCookie = await signIn("second-adult");
  const created = await post(ownerCookie, `/api/teams/${teamId}/invitations`, {
    invitedRole: "adult",
    inviteeLabel: "Casey's parent",
    recipientBinding: { kind: "confirmed_person", personId: GUARDIAN_ID },
    participantId: casey,
    relationship: "parent",
  });
  expect(created.status).toBe(201);
  const inviteUrl =
    (json(created) as { invitation: { inviteUrl?: string } }).invitation.inviteUrl ?? "";
  const accepted = await post(guardianCookie, "/api/invitations/accept", {
    token: inviteUrl.slice("/invite#".length),
  });
  expect(accepted.status).toBe(200);
  return { guardianCookie, teamId, seasonId, casey };
}

function run(statement: string, params: unknown[] = []) {
  return async (sql: SqlDatabase) => {
    await sql.prepare(statement).run(params);
  };
}

const archiveOrganization = run("UPDATE organizations SET status = 'archived' WHERE id = ?", [
  ORGANIZATION_ID,
]);
const revokeGuardianship = run(
  "UPDATE guardian_relationships SET status = 'revoked' WHERE guardian_person_id = ?",
  [GUARDIAN_ID],
);
const revokeGuardianMembership = run(
  "UPDATE adult_memberships SET status = 'revoked' WHERE person_id = ?",
  [GUARDIAN_ID],
);

async function count(table: string): Promise<number> {
  const row = (await opened.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get([])) as {
    count: number;
  };
  return row.count;
}

describe("lesson answers on one guarded batch", () => {
  const answerPath = (fixture: Fixture) => `/api/teams/${fixture.teamId}/lessons/current/answers`;
  const answerCorrectly = (fixture: Fixture) =>
    post(fixture.guardianCookie, answerPath(fixture), {
      participantId: fixture.casey,
      quizId: quizItem.id,
      answer: quizItem.answer,
    });

  it("records the answer and its check_passed event", async () => {
    const fixture = await guardianOfCasey();

    const response = await answerCorrectly(fixture);

    expect(response.status).toBe(200);
    expect(json(response)).toMatchObject({
      answer: { participantId: fixture.casey, quizId: quizItem.id, outcome: "correct" },
      feedback: quizItem.feedback.correct,
    });
    expect(await count("lesson_answers")).toBe(1);
    expect(await count("skill_events")).toBe(1);
  });

  it.each([
    ["the guardianship is revoked", revokeGuardianship, { error: "participant not found" }],
    ["the guardian's membership is revoked", revokeGuardianMembership, { error: "team not found" }],
    ["the organization is archived", archiveOrganization, { error: "team not found" }],
  ])("writes nothing and answers the old 404 when %s before the batch", async (_, revoke, body) => {
    const fixture = await guardianOfCasey();

    between.beforeNextBatch(GUARDED_BATCH, revoke);
    const response = await answerCorrectly(fixture);

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(404);
    expect(json(response)).toEqual(body);
    expect(await count("lesson_answers")).toBe(0);
    expect(await count("skill_events")).toBe(0);
  });

  it("writes nothing when the season's lesson age band changes before the batch", async () => {
    const fixture = await guardianOfCasey();

    between.beforeNextBatch(
      GUARDED_BATCH,
      run("UPDATE seasons SET lesson_age_band = ? WHERE id = ?", [
        AGE_BAND_WITHOUT_THE_EPISODE,
        fixture.seasonId,
      ]),
    );
    const response = await answerCorrectly(fixture);

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(404);
    expect(json(response)).toEqual({ error: "lesson not found" });
    expect(await count("lesson_answers")).toBe(0);
    expect(await count("skill_events")).toBe(0);
  });

  it("writes nothing when an earlier active season appears before the batch", async () => {
    const fixture = await guardianOfCasey();
    const stamp = new Date(NOW).toISOString();

    between.beforeNextBatch(
      GUARDED_BATCH,
      run(
        "INSERT INTO seasons (id, team_id, label, start_date, end_date, time_zone, lesson_age_band, status, created_at, updated_at) VALUES ('season_earlier', ?, 'Summer 2026', '2026-06-01', '2026-12-01', 'UTC', ?, 'active', ?, ?)",
        [fixture.teamId, AGE_BAND_WITHOUT_THE_EPISODE, stamp, stamp],
      ),
    );
    const response = await answerCorrectly(fixture);

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(404);
    expect(json(response)).toEqual({ error: "lesson not found" });
    expect(await count("lesson_answers")).toBe(0);
  });

  it("keeps one answer and one event when the same answer lands before the batch", async () => {
    const fixture = await guardianOfCasey();
    let first: { status: number; body: string } | undefined;
    between.beforeNextBatch(GUARDED_BATCH, async () => {
      first = await answerCorrectly(fixture);
    });

    const second = await answerCorrectly(fixture);

    expect(between.firedCount()).toBe(1);
    expect(first?.status).toBe(200);
    expect(second.status).toBe(200);
    expect(json(second)).toMatchObject({
      answer: { outcome: "correct" },
      feedback: quizItem.feedback.correct,
    });
    expect(await count("lesson_answers")).toBe(1);
    expect(await count("skill_events")).toBe(1);
  });
});

describe("dev skill events on one guarded batch", () => {
  const seedPath = (fixture: Fixture) =>
    `/api/dev/teams/${fixture.teamId}/participants/${fixture.casey}/skill-events`;

  function drills(participantId: string, total: number) {
    return Array.from({ length: total }, (_, index) => {
      const occurredAt = NOW - (index % 7) * DAY_MS;
      return {
        contract: "skill.events/v0",
        id: `${seedEventIdStem(participantId)}seed${index}`,
        playerId: playerIdFor(participantId),
        occurredAt: new Date(occurredAt).toISOString(),
        localDate: new Date(occurredAt).toISOString().slice(0, 10),
        app: "snackday",
        type: "drill_completed",
        skill: "infield.ready-position",
        source: { kind: "drill", id: "seed/infield-ready-position" },
      };
    });
  }

  it.each([
    ["the guardianship is revoked", revokeGuardianship, { error: "participant not found" }],
    ["the guardian's membership is revoked", revokeGuardianMembership, { error: "team not found" }],
    ["the organization is archived", archiveOrganization, { error: "team not found" }],
  ])("writes nothing and answers the old 404 when %s before the batch", async (_, revoke, body) => {
    const fixture = await guardianOfCasey();

    between.beforeNextBatch(GUARDED_BATCH, revoke);
    const response = await post(
      fixture.guardianCookie,
      seedPath(fixture),
      drills(fixture.casey, 7),
    );

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(404);
    expect(json(response)).toEqual(body);
    expect(await count("skill_events")).toBe(0);
  });

  it("writes once and answers the other request 409 when both claim the same ids", async () => {
    const fixture = await guardianOfCasey();
    const events = drills(fixture.casey, 7);
    let winner: { status: number; body: string } | undefined;
    between.beforeNextBatch(GUARDED_BATCH, async () => {
      winner = await post(fixture.guardianCookie, seedPath(fixture), events);
    });

    const loser = await post(fixture.guardianCookie, seedPath(fixture), events);

    expect(between.firedCount()).toBe(1);
    expect(winner?.status).toBe(200);
    expect(json(winner ?? { body: "{}" })).toEqual({ recorded: 7, duplicates: 0 });
    expect(loser.status).toBe(409);
    expect(json(loser)).toEqual({
      error: "event 0 conflicts with an existing or reserved event id",
    });
    expect(await count("skill_events")).toBe(7);
  });

  it("names the first taken id when a racing write takes a later one", async () => {
    const fixture = await guardianOfCasey();
    const events = drills(fixture.casey, 7);
    between.beforeNextBatch(GUARDED_BATCH, async () => {
      const racing = await post(fixture.guardianCookie, seedPath(fixture), [events[3]]);
      expect(racing.status).toBe(200);
    });

    const response = await post(fixture.guardianCookie, seedPath(fixture), events);

    expect(response.status).toBe(409);
    expect(json(response)).toEqual({
      error: "event 3 conflicts with an existing or reserved event id",
    });
    expect(await count("skill_events")).toBe(1);
  });

  it("splits the largest request into statements under D1's bound parameter limit", async () => {
    const fixture = await guardianOfCasey();
    batchParameterCounts.length = 0;

    const response = await post(
      fixture.guardianCookie,
      seedPath(fixture),
      drills(fixture.casey, DEV_SKILL_EVENTS_MAX_BATCH),
    );

    expect(response.status).toBe(200);
    expect(json(response)).toEqual({ recorded: DEV_SKILL_EVENTS_MAX_BATCH, duplicates: 0 });
    expect(await count("skill_events")).toBe(DEV_SKILL_EVENTS_MAX_BATCH);
    expect(batchParameterCounts.length).toBeGreaterThan(2);
    expect(Math.max(...batchParameterCounts)).toBeLessThan(D1_MAX_BOUND_PARAMETERS);
  });
});
