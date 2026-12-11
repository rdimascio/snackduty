import { createApp } from "@lesto/kernel";
import type { App } from "@lesto/kernel";
import { openSqlite } from "@lesto/runtime";
import type { AnyLestoResponse } from "@lesto/web";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { devSnackdaySignIn } from "../app/ballplayer/notice";
import { ballplayerNoticePage } from "../app/ballplayer/notice-page";
import { coachHome } from "../app/coach/home-page";
import { staticLessonCatalog } from "../app/lessons/catalog";
import { createApplication } from "../app/lib/server/composition";
import { DEV_PERSONAS, identityServices } from "../app/lib/server/identity";
import {
  BALLPLAYER_ORGANIZATION_ID,
  COACH_ORGANIZATION_ID,
  SNACKDAY_ORGANIZATION_ID,
} from "../app/lib/server/organizations";
import { aesGcmInvitationPayloadCipher } from "../app/lib/server/invitation-sends";
import { devInviteDeliverer } from "../app/lib/server/invite-delivery";
import { routeBrands, secureBrands } from "../app/server/brand-routing";
import { registerRuntimePages } from "../runtime/web-surface";

const SNACKDAY_HOST = "localhost:3000";
const OTHER_TENANT_HOSTS = ["coach.localhost:3000"] as const;
const RETIRED_BALLPLAYER_HOST = "ballplayer.localhost:3000";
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
const branded = routeBrands(config.app, {
  ballplayerNotice: ballplayerNoticePage(devSnackdaySignIn),
  coachHome,
});
await registerRuntimePages(branded);
const app: App = await createApp({ ...config, app: secureBrands(branded) });

async function clearState() {
  await sql.exec(
    "DELETE FROM team_write_log; DELETE FROM lesson_answers; DELETE FROM invitation_sends; DELETE FROM duty_slots; DELETE FROM event_attendance; DELETE FROM calendar_feed_tokens; DELETE FROM event_occurrences; DELETE FROM event_series; DELETE FROM adult_memberships; DELETE FROM invitations; DELETE FROM guardian_relationships; DELETE FROM memberships; DELETE FROM participants; DELETE FROM seasons; DELETE FROM teams; DELETE FROM lesto_sessions; DELETE FROM lesto_rate_limits; DELETE FROM accounts; DELETE FROM people;",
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

await sql.exec("CREATE TABLE team_write_log (team_id TEXT NOT NULL)");
await sql.exec(
  "CREATE TRIGGER team_write_audit AFTER UPDATE ON teams BEGIN INSERT INTO team_write_log (team_id) VALUES (old.id); END",
);

async function signInSecondAdult(): Promise<string> {
  const response = await app.handle("POST", "/api/dev/sign-in", {
    headers: { ...sameOrigin, host: SNACKDAY_HOST },
    body: { persona: "second-adult" },
  });
  expect(response.status).toBe(200);
  return header(response, "set-cookie").split(";", 1)[0] ?? "";
}

function tokenOf(inviteUrl: string | undefined): string {
  return (inviteUrl ?? "").split("#")[1] ?? "";
}

async function snackdayTeam() {
  const ownerCookie = await signIn();
  const adultCookie = await signInSecondAdult();
  const adultPersonId = DEV_PERSONAS["second-adult"].personId;
  const on = (method: string, path: string, body?: unknown) =>
    call(method, path, ownerCookie, SNACKDAY_HOST, body);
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
  const joined = await created<{ invitation: { inviteUrl?: string } }>(
    on("POST", `/api/teams/${team.id}/invitations`, {
      invitedRole: "adult",
      inviteeLabel: "Second adult",
      recipientBinding: { kind: "confirmed_person", personId: adultPersonId },
    }),
  );
  const accepted = await call("POST", "/api/invitations/accept", adultCookie, SNACKDAY_HOST, {
    token: tokenOf(joined.invitation.inviteUrl),
  });
  expect(accepted.status).toBe(200);
  const promotion = await created<{ invitation: { inviteUrl?: string } }>(
    on("POST", `/api/teams/${team.id}/invitations`, {
      invitedRole: "owner",
      inviteeLabel: "Second adult as owner",
      recipientBinding: { kind: "confirmed_person", personId: adultPersonId },
    }),
  );
  const pending = await created<{ invitation: { id: string } }>(
    on("POST", `/api/teams/${team.id}/invitations`, {
      invitedRole: "adult",
      inviteeLabel: "Another adult",
      recipientBinding: { kind: "verified_email", email: "pending-adult@snackday.test" },
    }),
  );
  const feed = await created<{ feed: { url: string } }>(
    on("POST", `/api/teams/${team.id}/calendar-feed`),
  );
  await sql.exec("DELETE FROM team_write_log");
  return {
    ownerCookie,
    adultCookie,
    adultPersonId,
    teamId: team.id,
    seasonId: season.id,
    participantId: participant.participantId,
    seriesId: event.series.id,
    occurrenceId,
    slotId: dutySlot.id,
    pendingInvitationId: pending.invitation.id,
    promotionToken: tokenOf(promotion.invitation.inviteUrl),
    feedPath: feed.feed.url,
  };
}

type Fixture = Awaited<ReturnType<typeof snackdayTeam>>;

type Caller = "owner" | "adult" | "nobody";

interface RouteCase {
  readonly path: (fixture: Fixture) => string;
  readonly body?: (fixture: Fixture) => unknown;
  readonly as?: Caller;
  readonly missing: unknown;
}

const TEAM_NOT_FOUND = { error: "team not found" };
const PARTICIPANT_NOT_FOUND = { error: "participant not found" };
const INVITATION_NOT_FOUND = { error: "invitation not found" };
const FEED_NOT_FOUND = { error: "calendar feed not found" };
const BRAND_ROUTER_NOT_FOUND = "Not Found";

const team = (fixture: Fixture) => `/api/teams/${fixture.teamId}`;
const season = (fixture: Fixture) => `${team(fixture)}/seasons/${fixture.seasonId}`;
const occurrence = (fixture: Fixture) => `${team(fixture)}/occurrences/${fixture.occurrenceId}`;
const slot = (fixture: Fixture) => `${occurrence(fixture)}/duty-slots/${fixture.slotId}`;
const coCoach = (fixture: Fixture) =>
  `${team(fixture)}/adult-members/${fixture.adultPersonId}/co-coach`;
const pendingInvitation = (fixture: Fixture) =>
  `${team(fixture)}/invitations/${fixture.pendingInvitationId}`;

const oneGame = (title: string) => ({
  title,
  kind: "game",
  schedule: {
    timeZone: "UTC",
    localTime: "12:00",
    durationMinutes: 60,
    frequency: "once",
    startDate: dateDaysFromNow(12),
  },
});

/**
 * Every route that names or reaches a team, keyed by verb and registered
 * pattern, in the order the own-host control runs them. A new team route
 * fails `covers every registered team route` until it is listed here.
 */
const ROUTE_CASES: ReadonlyMap<string, RouteCase> = new Map<string, RouteCase>([
  ["GET /api/teams/:teamId", { path: team, missing: TEAM_NOT_FOUND }],
  [
    "GET /api/teams/:teamId/seasons/:seasonId/roster",
    { path: (f) => `${season(f)}/roster`, missing: TEAM_NOT_FOUND },
  ],
  ["GET /api/teams/:teamId/events", { path: (f) => `${team(f)}/events`, missing: TEAM_NOT_FOUND }],
  [
    "GET /api/teams/:teamId/seasons/:seasonId/events",
    { path: (f) => `${season(f)}/events`, missing: TEAM_NOT_FOUND },
  ],
  [
    "GET /api/teams/:teamId/invitations",
    { path: (f) => `${team(f)}/invitations`, missing: TEAM_NOT_FOUND },
  ],
  [
    "GET /api/teams/:teamId/occurrences/:occurrenceId/duty-slots",
    { path: (f) => `${occurrence(f)}/duty-slots`, missing: TEAM_NOT_FOUND },
  ],
  [
    "GET /api/teams/:teamId/occurrences/:occurrenceId/attendance",
    { path: (f) => `${occurrence(f)}/attendance`, missing: TEAM_NOT_FOUND },
  ],
  [
    "GET /api/teams/:teamId/occurrences/:occurrenceId/export",
    { path: (f) => `${occurrence(f)}/export`, missing: TEAM_NOT_FOUND },
  ],
  [
    "GET /api/teams/:teamId/participants/:participantId/skill-card",
    {
      path: (f) => `${team(f)}/participants/${f.participantId}/skill-card`,
      missing: TEAM_NOT_FOUND,
    },
  ],
  [
    "GET /api/teams/:teamId/lessons/current",
    { path: (f) => `${team(f)}/lessons/current`, missing: TEAM_NOT_FOUND },
  ],
  [
    "GET /media/lessons/:teamId/:seriesId/:slug/video",
    {
      path: (f) => `/media/lessons/${f.teamId}/blooper/run-to-first/video`,
      missing: BRAND_ROUTER_NOT_FOUND,
    },
  ],
  [
    "GET /media/lessons/:teamId/:seriesId/:slug/poster",
    {
      path: (f) => `/media/lessons/${f.teamId}/blooper/run-to-first/poster`,
      missing: BRAND_ROUTER_NOT_FOUND,
    },
  ],
  [
    "GET /media/lessons/:teamId/:seriesId/:slug/captions/:lang",
    {
      path: (f) => `/media/lessons/${f.teamId}/blooper/run-to-first/captions/en`,
      missing: BRAND_ROUTER_NOT_FOUND,
    },
  ],
  [
    "GET /calendar/feed/:token",
    { path: (f) => f.feedPath, as: "nobody", missing: BRAND_ROUTER_NOT_FOUND },
  ],
  [
    "POST /api/teams/:teamId/seasons",
    {
      path: (f) => `${team(f)}/seasons`,
      body: () => ({
        label: "Next season",
        startDate: dateDaysFromNow(70),
        endDate: dateDaysFromNow(120),
        timeZone: "UTC",
      }),
      missing: TEAM_NOT_FOUND,
    },
  ],
  [
    "PUT /api/teams/:teamId/seasons/:seasonId/lesson-age-band",
    {
      path: (f) => `${season(f)}/lesson-age-band`,
      body: () => ({ lessonAgeBand: { min: 6, max: 8 } }),
      missing: TEAM_NOT_FOUND,
    },
  ],
  [
    "POST /api/teams/:teamId/seasons/:seasonId/participants",
    {
      path: (f) => `${season(f)}/participants`,
      body: () => ({ displayName: "Rowan Kid" }),
      missing: TEAM_NOT_FOUND,
    },
  ],
  [
    "POST /api/teams/:teamId/seasons/:seasonId/roster/import/preview",
    {
      path: (f) => `${season(f)}/roster/import/preview`,
      body: () => ({ csv: "Name\nRiley Kid\n" }),
      missing: TEAM_NOT_FOUND,
    },
  ],
  [
    "POST /api/teams/:teamId/seasons/:seasonId/roster/import",
    {
      path: (f) => `${season(f)}/roster/import`,
      body: () => ({ rows: [] }),
      missing: TEAM_NOT_FOUND,
    },
  ],
  [
    "POST /api/participants/:participantId/guardians",
    {
      path: (f) => `/api/participants/${f.participantId}/guardians`,
      body: () => ({ displayName: "Pat Parent", relationship: "parent" }),
      missing: PARTICIPANT_NOT_FOUND,
    },
  ],
  [
    "POST /api/teams/:teamId/seasons/:seasonId/events",
    {
      path: (f) => `${season(f)}/events`,
      body: () => oneGame("Sunday game"),
      missing: TEAM_NOT_FOUND,
    },
  ],
  [
    "POST /api/teams/:teamId/events/:seriesId/update",
    {
      path: (f) => `${team(f)}/events/${f.seriesId}/update`,
      body: () => oneGame("Moved game"),
      missing: TEAM_NOT_FOUND,
    },
  ],
  [
    "POST /api/teams/:teamId/occurrences/:occurrenceId/duty-slots",
    {
      path: (f) => `${occurrence(f)}/duty-slots`,
      body: () => ({ label: "Bring water" }),
      missing: TEAM_NOT_FOUND,
    },
  ],
  [
    "POST /api/teams/:teamId/occurrences/:occurrenceId/duty-slots/:slotId/claim",
    { path: (f) => `${slot(f)}/claim`, missing: TEAM_NOT_FOUND },
  ],
  [
    "POST /api/teams/:teamId/occurrences/:occurrenceId/duty-slots/:slotId/release",
    { path: (f) => `${slot(f)}/release`, missing: TEAM_NOT_FOUND },
  ],
  [
    "POST /api/teams/:teamId/occurrences/:occurrenceId/duty-slots/:slotId/assignment",
    {
      path: (f) => `${slot(f)}/assignment`,
      body: () => ({ assigneePersonId: DEV_PERSONAS.default.personId }),
      missing: TEAM_NOT_FOUND,
    },
  ],
  [
    "POST /api/teams/:teamId/occurrences/:occurrenceId/attendance",
    {
      path: (f) => `${occurrence(f)}/attendance`,
      body: (f) => ({ participantId: f.participantId, status: "yes" }),
      missing: TEAM_NOT_FOUND,
    },
  ],
  [
    "POST /api/teams/:teamId/occurrences/:occurrenceId/cancel",
    {
      path: (f) => `${occurrence(f)}/cancel`,
      body: () => ({ reason: "Rain" }),
      missing: TEAM_NOT_FOUND,
    },
  ],
  [
    "POST /api/teams/:teamId/calendar-feed",
    { path: (f) => `${team(f)}/calendar-feed`, missing: TEAM_NOT_FOUND },
  ],
  [
    "POST /api/teams/:teamId/calendar-feed/revoke",
    { path: (f) => `${team(f)}/calendar-feed/revoke`, missing: TEAM_NOT_FOUND },
  ],
  [
    "POST /api/teams/:teamId/invitations",
    {
      path: (f) => `${team(f)}/invitations`,
      body: () => ({
        invitedRole: "adult",
        inviteeLabel: "Third adult",
        recipientBinding: { kind: "verified_email", email: "third-adult@snackday.test" },
      }),
      missing: TEAM_NOT_FOUND,
    },
  ],
  [
    "POST /api/teams/:teamId/invitations/:invitationId/resend",
    { path: (f) => `${pendingInvitation(f)}/resend`, body: () => ({}), missing: TEAM_NOT_FOUND },
  ],
  [
    "POST /api/teams/:teamId/invitations/:invitationId/revoke",
    { path: (f) => `${pendingInvitation(f)}/revoke`, missing: TEAM_NOT_FOUND },
  ],
  [
    "POST /api/teams/:teamId/adult-members/:personId/co-coach/grant",
    { path: (f) => `${coCoach(f)}/grant`, missing: TEAM_NOT_FOUND },
  ],
  [
    "POST /api/teams/:teamId/adult-members/:personId/co-coach/revoke",
    { path: (f) => `${coCoach(f)}/revoke`, missing: TEAM_NOT_FOUND },
  ],
  [
    "POST /api/teams/:teamId/lessons/current/answers",
    {
      path: (f) => `${team(f)}/lessons/current/answers`,
      body: (f) => ({
        participantId: f.participantId,
        seriesId: "first-series",
        episodeSlug: "first-episode",
        quizId: "first-question",
        answer: 0,
      }),
      missing: TEAM_NOT_FOUND,
    },
  ],
  [
    "POST /api/invitations/preview",
    {
      path: () => "/api/invitations/preview",
      body: (f) => ({ token: f.promotionToken }),
      as: "nobody",
      missing: INVITATION_NOT_FOUND,
    },
  ],
  [
    "POST /api/invitations/accept",
    {
      path: () => "/api/invitations/accept",
      body: (f) => ({ token: f.promotionToken }),
      as: "adult",
      missing: INVITATION_NOT_FOUND,
    },
  ],
]);

/** Routes that reach a team without a `:teamId` in their pattern. */
const TEAM_REACHING_ROUTES: ReadonlySet<string> = new Set([
  "GET /calendar/feed/:token",
  "POST /api/participants/:participantId/guardians",
  "POST /api/invitations/preview",
  "POST /api/invitations/accept",
]);

function registeredTeamRoutes(): string[] {
  return config.app
    .routes()
    .map((route) => `${route.method.toUpperCase()} ${route.pattern}`)
    .filter((key) => key.includes(":teamId") || TEAM_REACHING_ROUTES.has(key))
    .toSorted();
}

function cookieFor(fixture: Fixture, as: Caller = "owner"): string {
  if (as === "nobody") return "";
  return as === "owner" ? fixture.ownerCookie : fixture.adultCookie;
}

function send(fixture: Fixture, key: string, routeCase: RouteCase, host: string) {
  const method = key.split(" ", 1)[0] ?? "GET";
  return call(
    method,
    routeCase.path(fixture),
    cookieFor(fixture, routeCase.as),
    host,
    routeCase.body?.(fixture),
  );
}

const SNAPSHOT_TABLES = [
  "teams",
  "seasons",
  "participants",
  "memberships",
  "guardian_relationships",
  "adult_memberships",
  "invitations",
  "invitation_sends",
  "calendar_feed_tokens",
  "event_series",
  "event_occurrences",
  "duty_slots",
  "event_attendance",
  "lesson_answers",
  "team_write_log",
] as const;

async function bodyOf(response: AnyLestoResponse): Promise<unknown> {
  const text = await textOf(response);
  return text.startsWith("{") ? (JSON.parse(text) as unknown) : text;
}

async function snapshot(): Promise<Record<string, unknown>> {
  const rows: Record<string, unknown> = {};
  for (const table of SNAPSHOT_TABLES) {
    rows[table] = await sql.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
  }
  return rows;
}

describe("a Snackday team requested through another tenant's host", () => {
  it("covers every registered team route", () => {
    expect(registeredTeamRoutes()).toEqual([...ROUTE_CASES.keys()].toSorted());
  });

  it("serves every route on the team's own host", async () => {
    const fixture = await snackdayTeam();
    for (const [key, routeCase] of ROUTE_CASES) {
      const response = await send(fixture, key, routeCase, SNACKDAY_HOST);
      const body = await bodyOf(response);
      expect({
        key,
        missing:
          response.status === 404 && JSON.stringify(body) === JSON.stringify(routeCase.missing),
      }).toEqual({
        key,
        missing: false,
      });
    }
  });

  for (const host of OTHER_TENANT_HOSTS) {
    it(`answers every route on ${host} as missing, and writes nothing, not even a lock on the team row`, async () => {
      const fixture = await snackdayTeam();
      const before = await snapshot();
      for (const [key, routeCase] of ROUTE_CASES) {
        const response = await send(fixture, key, routeCase, host);
        expect({ key, status: response.status, body: await bodyOf(response) }).toEqual({
          key,
          status: 404,
          body: routeCase.missing,
        });
      }
      expect(await snapshot()).toEqual(before);
    });

    it(`lists no team on ${host}`, async () => {
      const fixture = await snackdayTeam();
      const response = await call("GET", "/api/teams", fixture.ownerCookie, host);
      expect(response.status).toBe(200);
      expect(await json(response)).toEqual({ teams: [] });
    });
  }

  it("answers every route on the retired Ballplayer host with the plain 404, and writes nothing", async () => {
    const fixture = await snackdayTeam();
    const before = await snapshot();
    for (const [key, routeCase] of ROUTE_CASES) {
      const response = await send(fixture, key, routeCase, RETIRED_BALLPLAYER_HOST);
      expect({ key, status: response.status, body: await bodyOf(response) }).toEqual({
        key,
        status: 404,
        body: "Not Found",
      });
    }
    expect(await snapshot()).toEqual(before);
  });

  it("answers a calendar feed as missing on a host of another organization", async () => {
    const fixture = await snackdayTeam();
    expect((await call("GET", fixture.feedPath, "", SNACKDAY_HOST)).status).toBe(200);
    await sql
      .prepare("UPDATE teams SET organization_id = ? WHERE id = ?")
      .run([BALLPLAYER_ORGANIZATION_ID, fixture.teamId]);

    const response = await call("GET", fixture.feedPath, "", SNACKDAY_HOST);
    expect({ status: response.status, body: await bodyOf(response) }).toEqual({
      status: 404,
      body: FEED_NOT_FOUND,
    });
  });
});

describe("a team created on another organization's host", () => {
  const COACH_HOST = OTHER_TENANT_HOSTS[0];

  async function organizationOf(teamId: string) {
    return sql.prepare("SELECT organization_id FROM teams WHERE id = ?").get([teamId]);
  }

  async function teamOn(cookie: string, host: string): Promise<string> {
    const { team } = await created<{ team: { id: string } }>(
      call("POST", "/api/teams", cookie, host, { name: "Coach Pitch Comets" }),
    );
    return team.id;
  }

  it("belongs to the organization of the host it was created on", async () => {
    const cookie = await signIn();
    const coach = await teamOn(cookie, COACH_HOST);
    const snackday = await teamOn(cookie, SNACKDAY_HOST);

    expect(await organizationOf(coach)).toEqual({ organization_id: COACH_ORGANIZATION_ID });
    expect(await organizationOf(snackday)).toEqual({ organization_id: SNACKDAY_ORGANIZATION_ID });
  });

  it("answers as missing on a host of another organization, both ways", async () => {
    const cookie = await signIn();
    const coach = await teamOn(cookie, COACH_HOST);
    const snackday = await teamOn(cookie, SNACKDAY_HOST);

    expect((await call("GET", `/api/teams/${coach}`, cookie, COACH_HOST)).status).toBe(200);
    expect((await call("GET", `/api/teams/${snackday}`, cookie, SNACKDAY_HOST)).status).toBe(200);
    for (const [teamId, host] of [
      [coach, SNACKDAY_HOST],
      [snackday, COACH_HOST],
    ] as const) {
      const response = await call("GET", `/api/teams/${teamId}`, cookie, host);
      expect({ host, status: response.status, body: await json(response) }).toEqual({
        host,
        status: 404,
        body: { error: "team not found" },
      });
    }
  });
});
