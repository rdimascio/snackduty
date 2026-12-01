import { createApp } from "@lesto/kernel";
import type { App } from "@lesto/kernel";
import { openSqlite } from "@lesto/runtime";
import type { AnyLestoResponse } from "@lesto/web";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { ballplayerHome } from "../app/ballplayer/home-page";
import { coachHome } from "../app/coach/home-page";
import { staticLessonCatalog } from "../app/lessons/catalog";
import { createApplication } from "../app/lib/server/composition";
import { identityServices } from "../app/lib/server/identity";
import { aesGcmInvitationPayloadCipher } from "../app/lib/server/invitation-outbox";
import { devInviteDeliverer } from "../app/lib/server/invite-delivery";
import { routeBrands, secureBrands } from "../app/server/brand-routing";
import { registerRuntimePages } from "../runtime/web-surface";

const SNACKDAY_HOST = "localhost:3000";
const TEAM_NOT_FOUND = { error: "team not found" };
const OTHER_TENANT_HOSTS = ["coach.localhost:3000", "ballplayer.localhost:3000"] as const;
const sameOrigin = { "sec-fetch-site": "same-origin" };

const { db: sql } = await openSqlite(":memory:");
const services = await identityServices(sql, { mode: "development", clock: Date.now });
const { config } = createApplication({
  sql,
  db: services.db,
  sessions: services.sessions,
  mode: "development",
  clock: Date.now,
  developmentSignIn: true,
  inviteDelivery: devInviteDeliverer(),
  invitationCipher: aesGcmInvitationPayloadCipher(new Uint8Array(32).fill(7)),
  lessons: { enabled: true, catalog: staticLessonCatalog([]) },
});
const branded = routeBrands(config.app, { ballplayerHome, coachHome });
await registerRuntimePages(branded);
const app: App = await createApp({ ...config, app: secureBrands(branded) });

const WRITTEN_TABLES = [
  "teams",
  "seasons",
  "participants",
  "memberships",
  "guardian_relationships",
  "adult_memberships",
  "invitations",
  "invitation_delivery_outbox",
  "calendar_feed_tokens",
  "event_series",
  "event_occurrences",
  "duty_slots",
  "event_attendance",
  "lesson_answers",
] as const;

async function clearState() {
  await sql.exec(
    "DELETE FROM lesson_answers; DELETE FROM lesto_jobs; DELETE FROM invitation_delivery_outbox; DELETE FROM duty_slots; DELETE FROM event_attendance; DELETE FROM calendar_feed_tokens; DELETE FROM event_occurrences; DELETE FROM event_series; DELETE FROM adult_memberships; DELETE FROM invitations; DELETE FROM guardian_relationships; DELETE FROM memberships; DELETE FROM participants; DELETE FROM seasons; DELETE FROM teams; DELETE FROM lesto_sessions; DELETE FROM lesto_rate_limits; DELETE FROM accounts; DELETE FROM people;",
  );
}

beforeEach(clearState);
afterAll(clearState);

async function textOf(response: AnyLestoResponse): Promise<string> {
  const { body } = response;
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  return await new Response(body).text();
}

function header(response: AnyLestoResponse, name: string): string {
  const value = Object.entries(response.headers).find(([key]) => key.toLowerCase() === name)?.[1];
  return Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
}

async function json(response: AnyLestoResponse): Promise<unknown> {
  return JSON.parse(await textOf(response));
}

function call(method: string, path: string, cookie: string, host: string, body?: unknown) {
  return app.handle(method, path, {
    headers: { ...sameOrigin, cookie, host },
    ...(body === undefined ? {} : { body }),
  });
}

async function signIn(): Promise<string> {
  const response = await app.handle("POST", "/api/dev/sign-in", {
    headers: { ...sameOrigin, host: SNACKDAY_HOST },
  });
  expect(response.status).toBe(200);
  return header(response, "set-cookie").split(";", 1)[0] ?? "";
}

function dateDaysFromNow(days: number): string {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1_000).toISOString().slice(0, 10);
}

async function created<T>(response: Promise<AnyLestoResponse>): Promise<T> {
  const answered = await response;
  expect(answered.status).toBe(201);
  return (await json(answered)) as T;
}

async function snackdayTeam() {
  const cookie = await signIn();
  const on = (method: string, path: string, body?: unknown) =>
    call(method, path, cookie, SNACKDAY_HOST, body);
  const { team } = await created<{ team: { id: string } }>(
    on("POST", "/api/teams", { name: "Snackday Falcons" }),
  );
  const { season } = await created<{ season: { id: string } }>(
    on("POST", `/api/teams/${team.id}/seasons`, {
      label: "Current season",
      startDate: dateDaysFromNow(-30),
      endDate: dateDaysFromNow(60),
      timeZone: "UTC",
    }),
  );
  const { participant } = await created<{ participant: { participantId: string } }>(
    on("POST", `/api/teams/${team.id}/seasons/${season.id}/participants`, {
      displayName: "Casey Kid",
    }),
  );
  const event = await created<{ series: { id: string }; occurrences: { id: string }[] }>(
    on("POST", `/api/teams/${team.id}/seasons/${season.id}/events`, {
      title: "Saturday game",
      kind: "game",
      schedule: {
        timeZone: "UTC",
        localTime: "12:00",
        durationMinutes: 60,
        frequency: "once",
        startDate: dateDaysFromNow(10),
      },
    }),
  );
  const occurrenceId = event.occurrences[0]?.id ?? "";
  const { dutySlot } = await created<{ dutySlot: { id: string } }>(
    on("POST", `/api/teams/${team.id}/occurrences/${occurrenceId}/duty-slots`, {
      label: "Bring fruit",
    }),
  );
  return {
    cookie,
    teamId: team.id,
    seasonId: season.id,
    participantId: participant.participantId,
    seriesId: event.series.id,
    occurrenceId,
    slotId: dutySlot.id,
  };
}

type Fixture = Awaited<ReturnType<typeof snackdayTeam>>;

function readRoutes(fixture: Fixture): readonly string[] {
  const team = `/api/teams/${fixture.teamId}`;
  const occurrence = `${team}/occurrences/${fixture.occurrenceId}`;
  return [
    team,
    `${team}/seasons/${fixture.seasonId}/roster`,
    `${team}/events`,
    `${team}/seasons/${fixture.seasonId}/events`,
    `${team}/invitations`,
    `${occurrence}/duty-slots`,
    `${occurrence}/attendance`,
    `${occurrence}/export`,
    `${team}/participants/${fixture.participantId}/skill-card`,
    `${team}/lessons/current`,
  ];
}

function writeRoutes(fixture: Fixture): readonly (readonly [string, string, unknown])[] {
  const team = `/api/teams/${fixture.teamId}`;
  const occurrence = `${team}/occurrences/${fixture.occurrenceId}`;
  return [
    [
      "POST",
      `${team}/seasons`,
      {
        label: "Next season",
        startDate: dateDaysFromNow(70),
        endDate: dateDaysFromNow(120),
        timeZone: "UTC",
      },
    ],
    [
      "PUT",
      `${team}/seasons/${fixture.seasonId}/lesson-age-band`,
      { lessonAgeBand: { min: 6, max: 8 } },
    ],
    ["POST", `${team}/seasons/${fixture.seasonId}/participants`, { displayName: "Rowan Kid" }],
    [
      "POST",
      `/api/participants/${fixture.participantId}/guardians`,
      { displayName: "Pat Parent", relationship: "parent" },
    ],
    [
      "POST",
      `${team}/seasons/${fixture.seasonId}/events`,
      {
        title: "Sunday game",
        kind: "game",
        schedule: {
          timeZone: "UTC",
          localTime: "12:00",
          durationMinutes: 60,
          frequency: "once",
          startDate: dateDaysFromNow(12),
        },
      },
    ],
    ["POST", `${occurrence}/cancel`, { reason: "Rain" }],
    ["POST", `${occurrence}/duty-slots`, { label: "Bring water" }],
    ["POST", `${occurrence}/duty-slots/${fixture.slotId}/claim`, undefined],
    ["POST", `${occurrence}/attendance`, { participantId: fixture.participantId, status: "yes" }],
    ["POST", `${team}/calendar-feed`, undefined],
    [
      "POST",
      `${team}/invitations`,
      {
        invitedRole: "adult",
        inviteeLabel: "Another adult",
        recipientBinding: { kind: "verified_email", email: "another-adult@snackday.test" },
      },
    ],
  ];
}

async function tableCounts(): Promise<Record<string, unknown>> {
  const counts: Record<string, unknown> = {};
  for (const table of WRITTEN_TABLES) {
    counts[table] = await sql.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get();
  }
  counts["occurrence"] = await sql
    .prepare("SELECT status, cancelled_reason FROM event_occurrences")
    .all();
  counts["slots"] = await sql.prepare("SELECT assignee_person_id FROM duty_slots").all();
  counts["seasons"] = await sql.prepare("SELECT lesson_age_band FROM seasons").all();
  return counts;
}

describe("a Snackday team requested through another tenant's host", () => {
  it("finds the team on its own host", async () => {
    const fixture = await snackdayTeam();
    for (const path of readRoutes(fixture)) {
      const response = await call("GET", path, fixture.cookie, SNACKDAY_HOST);
      const text = await textOf(response);
      expect({
        path,
        missingTeam: response.status === 404 && text.includes("team not found"),
      }).toEqual({ path, missingTeam: false });
    }
  });

  for (const host of OTHER_TENANT_HOSTS) {
    it(`answers every read on ${host} with the missing-team 404`, async () => {
      const fixture = await snackdayTeam();
      for (const path of readRoutes(fixture)) {
        const response = await call("GET", path, fixture.cookie, host);
        expect({ path, status: response.status, body: await json(response) }).toEqual({
          path,
          status: 404,
          body: TEAM_NOT_FOUND,
        });
      }
    });

    it(`lists no team on ${host}`, async () => {
      const fixture = await snackdayTeam();
      const response = await call("GET", "/api/teams", fixture.cookie, host);
      expect(response.status).toBe(200);
      expect(await json(response)).toEqual({ teams: [] });
    });

    it(`answers every write on ${host} with a 404 and writes nothing`, async () => {
      const fixture = await snackdayTeam();
      const before = await tableCounts();
      for (const [method, path, body] of writeRoutes(fixture)) {
        const response = await call(method, path, fixture.cookie, host, body);
        expect({ method, path, status: response.status, body: await json(response) }).toEqual({
          method,
          path,
          status: 404,
          body: path.startsWith("/api/participants/")
            ? { error: "participant not found" }
            : TEAM_NOT_FOUND,
        });
      }
      expect(await tableCounts()).toEqual(before);
    });
  }
});
