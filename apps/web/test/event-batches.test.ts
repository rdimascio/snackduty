import type { SqlDatabase } from "@lesto/db";
import { createApp } from "@lesto/kernel";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { failureMessage } from "../app/schedule/schedule-actions";
import { batchInterference } from "./support/batch-interference";
import { D1_BOUND_PARAMETER_LIMIT, d1ParameterLimit } from "./support/d1-parameter-limit";

process.env.LESTO_DB = ":memory:";
process.env.SNACKDAY_DEV_SIGN_IN = "true";

const NOW = Date.parse("2029-01-10T12:00:00.000Z");
const MAX_SERIES_OCCURRENCES = 200;
const OCCURRENCE_CHECKS_PER_STATEMENT = 15;
const CREATE_STATEMENTS = 1 + MAX_SERIES_OCCURRENCES + 1;
const EDIT_STATEMENTS =
  1 +
  MAX_SERIES_OCCURRENCES +
  1 +
  Math.ceil(MAX_SERIES_OCCURRENCES / OCCURRENCE_CHECKS_PER_STATEMENT) +
  1;

let largestStatement = 0;
let batchSizes: number[] = [];
function recordParameters(sql: SqlDatabase): SqlDatabase {
  return {
    ...(sql.dialect === undefined ? {} : { dialect: sql.dialect }),
    exec: (text) => sql.exec(text),
    prepare: (text) => sql.prepare(text),
    transaction: (fn) => sql.transaction(fn),
    batch: (statements) => {
      batchSizes.push(statements.length);
      for (const statement of statements) {
        largestStatement = Math.max(largestStatement, statement.params.length);
      }
      return sql.batch(statements);
    },
  };
}

let interference: ReturnType<typeof batchInterference> | undefined;
const [{ default: config, services }, { DEV_PERSONAS, ensureDevelopmentPersona }] =
  await Promise.all([
    import("./support/application").then((module) =>
      module.testApplication(() => NOW, {
        wrapSql: (sql) => {
          interference = batchInterference(recordParameters(d1ParameterLimit(sql)));
          return interference.sql;
        },
      }),
    ),
    import("../app/lib/server/identity"),
  ]);
if (interference === undefined) throw new Error("The batch interference wrapper is not installed.");
const between = interference;

const app = await createApp(config);

const ADULT_ID = DEV_PERSONAS["second-adult"].personId;
const GUARDED_BATCH = "batch_guard";
const REQUEST_ID = "0b6f7c1e-4c1f-4a5e-9d0a-7f2b9e3c5a11";

async function clearState() {
  between.reset();
  largestStatement = 0;
  batchSizes = [];
  await config.db.exec(
    "DELETE FROM event_creation_receipts; DELETE FROM invitation_sends; DELETE FROM duty_slots; DELETE FROM event_attendance; DELETE FROM calendar_feed_tokens; DELETE FROM event_occurrences; DELETE FROM event_series; DELETE FROM adult_memberships; DELETE FROM invitations; DELETE FROM guardian_relationships; DELETE FROM memberships; DELETE FROM participants; DELETE FROM seasons; DELETE FROM teams; DELETE FROM lesto_sessions; DELETE FROM lesto_rate_limits; DELETE FROM accounts; DELETE FROM people;",
  );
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
  coachCookie: string;
  teamId: string;
  seasonId: string;
}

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
      inviteeLabel: "Second coach",
      recipientBinding: { kind: "confirmed_person", personId: ADULT_ID },
    },
  });
  expect(invitation.status).toBe(201);
  const token =
    (json(invitation) as { invitation: { inviteUrl: string } }).invitation.inviteUrl.split(
      "#",
    )[1] ?? "";
  const coachCookie = await signIn("second-adult");
  const accepted = await app.handle("POST", "/api/invitations/accept", {
    headers: { ...sameOrigin, cookie: coachCookie },
    body: { token },
  });
  expect(accepted.status).toBe(200);
  await config.db
    .prepare("UPDATE adult_memberships SET role = 'coach' WHERE person_id = ?")
    .run([ADULT_ID]);

  return { ownerCookie, coachCookie, teamId, seasonId };
}

function schedule(untilDate: string, startDate = "2029-02-06") {
  return {
    timeZone: "UTC",
    localTime: "17:00",
    durationMinutes: 60,
    frequency: "weekly",
    byWeekday: ["tuesday"],
    startDate,
    untilDate,
  };
}

const FOUR_TUESDAYS = "2029-02-27";
const TWO_TUESDAYS = "2029-02-13";
const SIX_TUESDAYS = "2029-03-13";
const SEVEN_TUESDAYS = "2029-03-20";

function series(untilDate: string, extra: Record<string, unknown> = {}) {
  return { title: "Practice", kind: "practice", schedule: schedule(untilDate), ...extra };
}

function gameWithSnacks(startDate = "2029-02-03") {
  return {
    title: "Saturday game",
    kind: "game",
    schedule: {
      timeZone: "UTC",
      localTime: "12:00",
      durationMinutes: 60,
      frequency: "once",
      startDate,
    },
    requestId: REQUEST_ID,
    snackDuty: { label: "Bring fruit" },
  };
}

function create(fixture: Fixture, cookie: string, body: unknown) {
  return app.handle("POST", `/api/teams/${fixture.teamId}/seasons/${fixture.seasonId}/events`, {
    headers: { ...sameOrigin, cookie },
    body,
  });
}

function update(fixture: Fixture, cookie: string, seriesId: string, body: unknown) {
  return app.handle("POST", `/api/teams/${fixture.teamId}/events/${seriesId}/update`, {
    headers: { ...sameOrigin, cookie },
    body,
  });
}

async function createSeriesId(fixture: Fixture, body: unknown = series(FOUR_TUESDAYS)) {
  const response = await create(fixture, fixture.ownerCookie, body);
  expect(response.status).toBe(201);
  return (json(response) as { series: { id: string } }).series.id;
}

async function count(table: string) {
  const row = (await config.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()) as {
    count: number;
  };
  return row.count;
}

async function occurrenceStates(seriesId: string) {
  return config.db
    .prepare(
      "SELECT local_date, status, cancelled_reason FROM event_occurrences WHERE series_id = ? ORDER BY local_date",
    )
    .all([seriesId]);
}

function downgradeCoach() {
  return async (sql: SqlDatabase) => {
    await sql
      .prepare("UPDATE adult_memberships SET role = 'adult' WHERE person_id = ?")
      .run([ADULT_ID]);
  };
}

const scheduled = (localDate: string) => ({
  local_date: localDate,
  status: "scheduled",
  cancelled_reason: null,
});
const machineCancelled = (localDate: string) => ({
  local_date: localDate,
  status: "cancelled",
  cancelled_reason: "Removed by schedule change",
});

describe("event creation on one guarded batch", () => {
  it("replays the same requestId as the same response and one series", async () => {
    const fixture = await buildFixture();
    const body = gameWithSnacks();

    const first = await create(fixture, fixture.ownerCookie, body);
    const replay = await create(fixture, fixture.ownerCookie, body);

    expect(first.status).toBe(201);
    expect(replay.status).toBe(201);
    expect(json(replay)).toEqual(json(first));
    expect(await count("event_series")).toBe(1);
    expect(await count("event_occurrences")).toBe(1);
    expect(await count("duty_slots")).toBe(1);
    expect(await count("event_creation_receipts")).toBe(1);
  });

  it("answers a same-key create that lands first with that create's response", async () => {
    const fixture = await buildFixture();
    const body = gameWithSnacks();
    let winner: { status: number; body: string } | undefined;
    between.beforeNextBatch(GUARDED_BATCH, async () => {
      winner = await create(fixture, fixture.ownerCookie, body);
    });

    const loser = await create(fixture, fixture.ownerCookie, body);

    expect(between.firedCount()).toBe(1);
    expect(winner?.status).toBe(201);
    expect(loser.status).toBe(201);
    expect(json(loser)).toEqual(json(winner ?? { body: "null" }));
    expect(await count("event_series")).toBe(1);
    expect(await count("event_occurrences")).toBe(1);
    expect(await count("duty_slots")).toBe(1);
    expect(await count("event_creation_receipts")).toBe(1);
  });

  it("answers a different body under a used requestId with the old 409", async () => {
    const fixture = await buildFixture();
    const first = await create(
      fixture,
      fixture.ownerCookie,
      series(FOUR_TUESDAYS, {
        requestId: REQUEST_ID,
      }),
    );
    expect(first.status).toBe(201);

    const reused = await create(
      fixture,
      fixture.ownerCookie,
      series(TWO_TUESDAYS, {
        requestId: REQUEST_ID,
      }),
    );

    expect(reused.status).toBe(409);
    expect(json(reused)).toEqual({
      error: "requestId was already used for a different event",
      code: "request_id_conflict",
    });
    expect(await count("event_series")).toBe(1);
  });

  it("writes nothing when the coach is downgraded before the batch", async () => {
    const fixture = await buildFixture();

    between.beforeNextBatch(GUARDED_BATCH, downgradeCoach());
    const response = await create(fixture, fixture.coachCookie, gameWithSnacks());

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(404);
    expect(json(response)).toEqual({ error: "team not found" });
    for (const table of [
      "event_series",
      "event_occurrences",
      "duty_slots",
      "event_creation_receipts",
    ]) {
      expect(await count(table)).toBe(0);
    }
  });
});

describe("series edits on one guarded batch", () => {
  it("writes nothing when the coach is downgraded before the batch", async () => {
    const fixture = await buildFixture();
    const seriesId = await createSeriesId(fixture);

    between.beforeNextBatch(GUARDED_BATCH, downgradeCoach());
    const response = await update(
      fixture,
      fixture.coachCookie,
      seriesId,
      series(TWO_TUESDAYS, {
        title: "Renamed",
      }),
    );

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(404);
    expect(json(response)).toEqual({ error: "team not found" });
    expect(
      await config.db.prepare("SELECT title FROM event_series WHERE id = ?").get([seriesId]),
    ).toEqual({ title: "Practice" });
    expect(await occurrenceStates(seriesId)).toEqual(
      ["2029-02-06", "2029-02-13", "2029-02-20", "2029-02-27"].map(scheduled),
    );
  });

  it("lets two concurrent edits both land, as if one ran after the other", async () => {
    const fixture = await buildFixture();
    const seriesId = await createSeriesId(fixture);

    const responses = await Promise.all([
      update(fixture, fixture.ownerCookie, seriesId, series(TWO_TUESDAYS)),
      update(fixture, fixture.ownerCookie, seriesId, series(SIX_TUESDAYS)),
    ]);

    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    const { until_date: untilDate } = (await config.db
      .prepare("SELECT until_date FROM event_series WHERE id = ?")
      .get([seriesId])) as { until_date: string };
    const twoLast = [
      scheduled("2029-02-06"),
      scheduled("2029-02-13"),
      ...["2029-02-20", "2029-02-27", "2029-03-06", "2029-03-13"].map(machineCancelled),
    ];
    const sixLast = [
      "2029-02-06",
      "2029-02-13",
      "2029-02-20",
      "2029-02-27",
      "2029-03-06",
      "2029-03-13",
    ].map(scheduled);
    expect([TWO_TUESDAYS, SIX_TUESDAYS]).toContain(untilDate);
    expect(await occurrenceStates(seriesId)).toEqual(
      untilDate === TWO_TUESDAYS ? twoLast : sixLast,
    );
  });

  it("re-reads when a competing edit reinstates dates this edit leaves cancelled", async () => {
    const fixture = await buildFixture();
    const seriesId = await createSeriesId(fixture);
    expect(
      (await update(fixture, fixture.ownerCookie, seriesId, series(TWO_TUESDAYS))).status,
    ).toBe(200);

    between.beforeNextBatch(GUARDED_BATCH, async () => {
      const competing = await update(fixture, fixture.ownerCookie, seriesId, series(FOUR_TUESDAYS));
      expect(competing.status).toBe(200);
    });
    const response = await update(
      fixture,
      fixture.ownerCookie,
      seriesId,
      series(TWO_TUESDAYS, { title: "Renamed" }),
    );

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(200);
    expect(
      await config.db
        .prepare("SELECT title, until_date FROM event_series WHERE id = ?")
        .get([seriesId]),
    ).toEqual({ title: "Renamed", until_date: TWO_TUESDAYS });
    expect(await occurrenceStates(seriesId)).toEqual([
      scheduled("2029-02-06"),
      scheduled("2029-02-13"),
      machineCancelled("2029-02-20"),
      machineCancelled("2029-02-27"),
    ]);
  });

  it("answers an edit with exactly the state it committed", async () => {
    const fixture = await buildFixture();
    const seriesId = await createSeriesId(fixture);
    expect(
      (await update(fixture, fixture.ownerCookie, seriesId, series(TWO_TUESDAYS))).status,
    ).toBe(200);

    const response = await update(
      fixture,
      fixture.ownerCookie,
      seriesId,
      series(SIX_TUESDAYS, {
        title: "Renamed",
        schedule: { ...schedule(SIX_TUESDAYS), localTime: "18:00" },
      }),
    );
    expect(response.status).toBe(200);

    const listed = await app.handle("GET", `/api/teams/${fixture.teamId}/events`, {
      headers: { ...sameOrigin, cookie: fixture.ownerCookie },
    });
    const [event] = (
      json(listed) as {
        events: Array<{ series: unknown; occurrences: Array<Record<string, unknown>> }>;
      }
    ).events;
    expect(json(response)).toEqual({
      series: event?.series,
      occurrences: event?.occurrences.map(
        ({ attendance: _attendance, ...occurrence }) => occurrence,
      ),
    });
  });

  it("reinstates dates a competing edit dropped before the batch", async () => {
    const fixture = await buildFixture();
    const seriesId = await createSeriesId(fixture);

    between.beforeNextBatch(GUARDED_BATCH, async () => {
      const competing = await update(fixture, fixture.ownerCookie, seriesId, series(TWO_TUESDAYS));
      expect(competing.status).toBe(200);
    });
    const response = await update(fixture, fixture.ownerCookie, seriesId, series(SIX_TUESDAYS));

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(200);
    expect(await occurrenceStates(seriesId)).toEqual(
      ["2029-02-06", "2029-02-13", "2029-02-20", "2029-02-27", "2029-03-06", "2029-03-13"].map(
        scheduled,
      ),
    );
  });

  it("cancels dates a competing edit added before the batch", async () => {
    const fixture = await buildFixture();
    const seriesId = await createSeriesId(fixture);

    between.beforeNextBatch(GUARDED_BATCH, async () => {
      const competing = await update(fixture, fixture.ownerCookie, seriesId, series(SIX_TUESDAYS));
      expect(competing.status).toBe(200);
    });
    const response = await update(fixture, fixture.ownerCookie, seriesId, series(TWO_TUESDAYS));

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(200);
    expect(await occurrenceStates(seriesId)).toEqual([
      scheduled("2029-02-06"),
      scheduled("2029-02-13"),
      ...["2029-02-20", "2029-02-27", "2029-03-06", "2029-03-13"].map(machineCancelled),
    ]);
  });

  it("keeps a human cancel that lands before a restoring edit", async () => {
    const fixture = await buildFixture();
    const seriesId = await createSeriesId(fixture);
    expect(
      (await update(fixture, fixture.ownerCookie, seriesId, series(TWO_TUESDAYS))).status,
    ).toBe(200);

    between.beforeNextBatch(GUARDED_BATCH, async (sql) => {
      await sql
        .prepare(
          "UPDATE event_occurrences SET cancelled_reason = 'Field flooded' WHERE series_id = ? AND local_date = '2029-02-20'",
        )
        .run([seriesId]);
    });
    const response = await update(fixture, fixture.ownerCookie, seriesId, series(FOUR_TUESDAYS));

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(200);
    expect(await occurrenceStates(seriesId)).toEqual([
      scheduled("2029-02-06"),
      scheduled("2029-02-13"),
      { local_date: "2029-02-20", status: "cancelled", cancelled_reason: "Field flooded" },
      scheduled("2029-02-27"),
    ]);
  });

  it("answers 409 when the series changes again before the retry", async () => {
    const fixture = await buildFixture();
    const seriesId = await createSeriesId(fixture);
    const competingEdit = (untilDate: string) => async () => {
      const competing = await update(fixture, fixture.ownerCookie, seriesId, series(untilDate));
      expect(competing.status).toBe(200);
    };

    between.beforeNextBatch(GUARDED_BATCH, async () => {
      await competingEdit(SIX_TUESDAYS)();
      between.beforeNextBatch(GUARDED_BATCH, competingEdit(SEVEN_TUESDAYS));
    });
    const response = await update(fixture, fixture.ownerCookie, seriesId, series(TWO_TUESDAYS));

    expect(between.firedCount()).toBe(2);
    expect(response.status).toBe(409);
    expect(json(response)).toEqual({
      error: "event series changed; reload and try again",
      code: "event_series_changed",
    });
    expect(failureMessage({ status: response.status, json: json(response) })).toBe(
      "Someone else changed this event. Reload the page and try again.",
    );
  });
});

describe("D1's bound parameter limit", () => {
  it("keeps every statement of a 200-occurrence create and edit under 100 parameters", async () => {
    const fixture = await buildFixture();
    const daily = (localTime: string) => ({
      title: "Camp",
      kind: "practice",
      schedule: {
        timeZone: "UTC",
        localTime,
        durationMinutes: 90,
        frequency: "weekly",
        byWeekday: ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"],
        startDate: "2029-02-01",
        untilDate: "2029-08-19",
      },
    });

    largestStatement = 0;
    batchSizes = [];
    const created = await create(fixture, fixture.ownerCookie, daily("09:00"));
    expect(created.status).toBe(201);
    const seriesId = (json(created) as { series: { id: string } }).series.id;
    const edited = await update(fixture, fixture.ownerCookie, seriesId, daily("10:00"));

    expect(edited.status).toBe(200);
    expect(await count("event_occurrences")).toBe(MAX_SERIES_OCCURRENCES);
    expect(largestStatement).toBeGreaterThan(0);
    expect(largestStatement).toBeLessThan(D1_BOUND_PARAMETER_LIMIT);
    expect(batchSizes).toEqual([CREATE_STATEMENTS, EDIT_STATEMENTS]);
  });

  it("lists a 200-occurrence series through the team and season reads", async () => {
    const fixture = await buildFixture();
    const created = await create(fixture, fixture.ownerCookie, {
      title: "Camp",
      kind: "practice",
      schedule: {
        timeZone: "UTC",
        localTime: "09:00",
        durationMinutes: 90,
        frequency: "weekly",
        byWeekday: ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"],
        startDate: "2029-02-01",
        untilDate: "2029-08-19",
      },
    });
    expect(created.status).toBe(201);

    for (const path of [
      `/api/teams/${fixture.teamId}/events`,
      `/api/teams/${fixture.teamId}/seasons/${fixture.seasonId}/events`,
    ]) {
      const listed = await app.handle("GET", path, {
        headers: { ...sameOrigin, cookie: fixture.ownerCookie },
      });
      expect(listed.status).toBe(200);
      const { events } = json(listed) as { events: { occurrences: unknown[] }[] };
      expect(events.map((event) => event.occurrences.length)).toEqual([MAX_SERIES_OCCURRENCES]);
    }
  });

  it("keeps machine-cancelled rows, which carry a reason, under 100 parameters per statement", async () => {
    const fixture = await buildFixture();
    const everyDay = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
    const camp = (untilDate: string) => ({
      title: "Camp",
      kind: "practice",
      schedule: {
        timeZone: "UTC",
        localTime: "09:00",
        durationMinutes: 90,
        frequency: "weekly",
        byWeekday: everyDay,
        startDate: "2029-02-01",
        untilDate,
      },
    });
    const created = await create(fixture, fixture.ownerCookie, camp("2029-08-19"));
    expect(created.status).toBe(201);
    const seriesId = (json(created) as { series: { id: string } }).series.id;

    largestStatement = 0;
    const shrunk = await update(fixture, fixture.ownerCookie, seriesId, camp("2029-02-01"));
    expect(shrunk.status).toBe(200);
    const shrinkLargest = largestStatement;
    largestStatement = 0;
    const grown = await update(fixture, fixture.ownerCookie, seriesId, camp("2029-08-19"));
    expect(grown.status).toBe(200);

    const cancelled = (await config.db
      .prepare("SELECT COUNT(*) AS count FROM event_occurrences WHERE status = 'cancelled'")
      .get()) as { count: number };
    expect(cancelled.count).toBe(0);
    expect(await count("event_occurrences")).toBe(MAX_SERIES_OCCURRENCES);
    expect(shrinkLargest).toBeLessThan(D1_BOUND_PARAMETER_LIMIT);
    expect(largestStatement).toBeLessThan(D1_BOUND_PARAMETER_LIMIT);
  });
});
