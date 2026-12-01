import { createApp } from "@lesto/kernel";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { SNACKDAY_ORGANIZATION_ID } from "../app/lib/server/organizations";

process.env.LESTO_DB = ":memory:";
process.env.SNACKDAY_DEV_SIGN_IN = "true";

const { default: config, services } = await import("./support/application").then((module) =>
  module.testApplication(),
);

const app = await createApp(config);
const { loadRoster } = await import("../app/lib/server/team-reads");

async function clearState() {
  await config.db.exec(
    "DELETE FROM adult_memberships; DELETE FROM invitations; DELETE FROM guardian_relationships; DELETE FROM memberships; DELETE FROM participants; DELETE FROM seasons; DELETE FROM teams; DELETE FROM lesto_sessions; DELETE FROM accounts; DELETE FROM people;",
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

async function signIn(): Promise<string> {
  const response = await app.handle("POST", "/api/dev/sign-in", {
    headers: { "sec-fetch-site": "same-origin" },
  });
  expect(response.status).toBe(200);
  return header(response, "set-cookie").split(";", 1)[0] ?? "";
}

const sameOrigin = { "sec-fetch-site": "same-origin" };
const childInput = { displayName: "Casey Kid", birthDate: "2018-04-09" };

async function createTeamAndSeason(cookie: string): Promise<{ teamId: string; seasonId: string }> {
  const createdTeam = await app.handle("POST", "/api/teams", {
    headers: { ...sameOrigin, cookie },
    body: { name: "T-Ball Tigers" },
  });
  expect(createdTeam.status).toBe(201);
  const teamId = (json(createdTeam) as { team: { id: string } }).team.id;

  const createdSeason = await app.handle("POST", `/api/teams/${teamId}/seasons`, {
    headers: { ...sameOrigin, cookie },
    body: {
      label: "Spring 2026",
      startDate: "2026-03-01",
      endDate: "2026-06-01",
      timeZone: "America/Los_Angeles",
    },
  });
  expect(createdSeason.status).toBe(201);

  return { teamId, seasonId: (json(createdSeason) as { season: { id: string } }).season.id };
}

async function addChild(cookie: string, teamId: string, seasonId: string): Promise<string> {
  const response = await app.handle(
    "POST",
    `/api/teams/${teamId}/seasons/${seasonId}/participants`,
    {
      headers: { ...sameOrigin, cookie },
      body: childInput,
    },
  );
  expect(response.status).toBe(201);
  return (json(response) as { participant: { participantId: string } }).participant.participantId;
}

async function attachGuardian(
  cookie: string,
  participantId: string,
  body: unknown,
): Promise<string> {
  const response = await app.handle("POST", `/api/participants/${participantId}/guardians`, {
    headers: { ...sameOrigin, cookie },
    body,
  });
  expect(response.status).toBe(201);
  return (json(response) as { guardian: { guardianId: string } }).guardian.guardianId;
}

async function insertForeignTeamAndSeason(): Promise<{ teamId: string; seasonId: string }> {
  const now = new Date().toISOString();
  await config.db
    .prepare(
      "INSERT INTO people (id, display_name, status, created_at, updated_at) VALUES (?, ?, 'active', ?, ?)",
    )
    .run(["person_foreign_adult", "Foreign Adult", now, now]);
  await config.db
    .prepare(
      "INSERT INTO teams (id, name, status, created_by_person_id, created_at, updated_at, organization_id) VALUES (?, ?, 'active', ?, ?, ?, ?)",
    )
    .run([
      "team_foreign",
      "Foreign Falcons",
      "person_foreign_adult",
      now,
      now,
      SNACKDAY_ORGANIZATION_ID,
    ]);
  await config.db
    .prepare(
      "INSERT INTO seasons (id, team_id, label, start_date, end_date, time_zone, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)",
    )
    .run([
      "season_foreign",
      "team_foreign",
      "Fall 2026",
      "2026-09-01",
      "2026-11-15",
      "America/Los_Angeles",
      now,
      now,
    ]);
  return { teamId: "team_foreign", seasonId: "season_foreign" };
}

describe("authorized team reads", () => {
  it("reauthorizes direct roster reads instead of trusting a forged access hint", async () => {
    const cookie = await signIn();
    const { teamId, seasonId } = await createTeamAndSeason(cookie);
    await addChild(cookie, teamId, seasonId);
    expect(
      await loadRoster(
        services.db,
        { teamId, organizationId: SNACKDAY_ORGANIZATION_ID },
        seasonId,
        {
          personId: "person_stranger",
          access: "manage",
        },
      ),
    ).toEqual([]);
    await config.db.exec("UPDATE accounts SET status = 'suspended'");
    expect(
      await loadRoster(
        services.db,
        { teamId, organizationId: SNACKDAY_ORGANIZATION_ID },
        seasonId,
        {
          personId: "person_dev_adult",
          access: "manage",
        },
      ),
    ).toEqual([]);
  });
  it("loads the real team roster and team list through the full journey", async () => {
    const cookie = await signIn();
    const { teamId, seasonId } = await createTeamAndSeason(cookie);
    const participantId = await addChild(cookie, teamId, seasonId);
    const firstGuardianId = await attachGuardian(cookie, participantId, {
      displayName: "Alex Guardian",
      relationship: "parent",
    });
    const secondGuardianId = await attachGuardian(cookie, participantId, {
      displayName: "Bailey Guardian",
      relationship: "caregiver",
      permissions: ["participant.read"],
    });

    const rosterRead = await app.handle("GET", `/api/teams/${teamId}/seasons/${seasonId}/roster`, {
      headers: { cookie },
    });
    expect(rosterRead.status).toBe(200);
    expect(json(rosterRead)).toEqual({
      roster: [
        {
          participantId,
          displayName: "Casey Kid",
          birthDate: "2018-04-09",
          status: "active",
          // No guardian invitation has been sent for this child yet.
          guardianInvitations: { pending: 0, expired: 0, accepted: 0 },
          guardians: [
            {
              guardianId: firstGuardianId,
              displayName: "Alex Guardian",
              relationship: "parent",
              permissions: ["participant.read", "participant.manage"],
              status: "active",
            },
            {
              guardianId: secondGuardianId,
              displayName: "Bailey Guardian",
              relationship: "caregiver",
              permissions: ["participant.read"],
              status: "active",
            },
          ],
        },
      ],
    });

    // The team list mirrors the single-team read exactly, wrapped in `teams`
    // and annotated with the caller's access level (the creator manages).
    const singleRead = await app.handle("GET", `/api/teams/${teamId}`, { headers: { cookie } });
    expect(singleRead.status).toBe(200);
    const listRead = await app.handle("GET", "/api/teams", { headers: { cookie } });
    expect(listRead.status).toBe(200);
    expect(json(listRead)).toEqual({
      teams: [
        {
          ...(json(singleRead) as Record<string, unknown>),
          access: "manage",
          capabilities: { read: true, manage: true, delegate: true },
        },
      ],
    });
    const listedTeam = (json(listRead) as { teams: { team: { id: string } }[] }).teams;
    expect(listedTeam).toHaveLength(1);
    expect(listedTeam[0]?.team.id).toBe(teamId);

    const serialized = JSON.stringify([json(rosterRead), json(listRead)]).toLowerCase();
    for (const forbidden of [
      "email",
      "account",
      "cookie",
      "token",
      "createdbypersonid",
      "person_id",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("returns an empty roster for a season with no participants", async () => {
    const cookie = await signIn();
    const { teamId, seasonId } = await createTeamAndSeason(cookie);

    const response = await app.handle("GET", `/api/teams/${teamId}/seasons/${seasonId}/roster`, {
      headers: { cookie },
    });

    expect(response.status).toBe(200);
    expect(json(response)).toEqual({ roster: [] });
  });

  it("returns an empty team list before any team exists", async () => {
    const cookie = await signIn();

    const response = await app.handle("GET", "/api/teams", { headers: { cookie } });

    expect(response.status).toBe(200);
    expect(json(response)).toEqual({ teams: [] });
  });

  it("exposes only active seasons and hides inactive season rosters", async () => {
    const cookie = await signIn();
    const { teamId, seasonId: activeSeasonId } = await createTeamAndSeason(cookie);
    await addChild(cookie, teamId, activeSeasonId);
    const now = new Date().toISOString();
    for (const [seasonId, status] of [
      ["season_archived", "archived"],
      ["season_unknown_status", "future"],
    ] as const) {
      await config.db
        .prepare(
          "INSERT INTO seasons (id, team_id, label, start_date, end_date, time_zone, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run([
          seasonId,
          teamId,
          `${status} season`,
          "2025-03-01",
          "2025-06-01",
          "America/Los_Angeles",
          status,
          now,
          now,
        ]);
    }

    for (const seasonId of ["season_archived", "season_unknown_status"]) {
      const roster = await app.handle("GET", `/api/teams/${teamId}/seasons/${seasonId}/roster`, {
        headers: { cookie },
      });
      expect(roster.status).toBe(404);
      expect(json(roster)).toEqual({ error: "team not found" });
    }

    const list = await app.handle("GET", "/api/teams", { headers: { cookie } });
    const single = await app.handle("GET", `/api/teams/${teamId}`, { headers: { cookie } });
    expect(list.status).toBe(200);
    expect(single.status).toBe(200);
    expect(
      (json(list) as { teams: { seasons: { id: string }[] }[] }).teams[0]?.seasons.map(
        (season) => season.id,
      ),
    ).toEqual([activeSeasonId]);
    expect(
      (json(single) as { seasons: { id: string }[] }).seasons.map((season) => season.id),
    ).toEqual([activeSeasonId]);

    const activeRoster = await app.handle(
      "GET",
      `/api/teams/${teamId}/seasons/${activeSeasonId}/roster`,
      { headers: { cookie } },
    );
    expect(activeRoster.status).toBe(200);
    expect((json(activeRoster) as { roster: unknown[] }).roster).toHaveLength(1);

    await config.db
      .prepare("UPDATE seasons SET status = 'archived' WHERE id = ?")
      .run([activeSeasonId]);
    const noActiveList = await app.handle("GET", "/api/teams", { headers: { cookie } });
    const noActiveSingle = await app.handle("GET", `/api/teams/${teamId}`, {
      headers: { cookie },
    });
    expect((json(noActiveList) as { teams: { seasons: unknown[] }[] }).teams[0]?.seasons).toEqual(
      [],
    );
    expect((json(noActiveSingle) as { seasons: unknown[] }).seasons).toEqual([]);
  });
});

describe("team read authorization boundaries", () => {
  it("hides a foreign team from the roster read and the team list", async () => {
    const cookie = await signIn();
    const { teamId } = await createTeamAndSeason(cookie);
    const foreign = await insertForeignTeamAndSeason();

    const rosterRead = await app.handle(
      "GET",
      `/api/teams/${foreign.teamId}/seasons/${foreign.seasonId}/roster`,
      { headers: { cookie } },
    );
    expect(rosterRead.status).toBe(404);
    expect(json(rosterRead)).toEqual({ error: "team not found" });

    const listRead = await app.handle("GET", "/api/teams", { headers: { cookie } });
    expect(listRead.status).toBe(200);
    const teamIds = (json(listRead) as { teams: { team: { id: string } }[] }).teams.map(
      (entry) => entry.team.id,
    );
    expect(teamIds).toEqual([teamId]);
  });

  it("returns 404 for a season that does not belong to the team", async () => {
    const cookie = await signIn();
    const { teamId } = await createTeamAndSeason(cookie);
    const other = await createTeamAndSeason(cookie);

    const mismatched = await app.handle(
      "GET",
      `/api/teams/${teamId}/seasons/${other.seasonId}/roster`,
      { headers: { cookie } },
    );
    const missing = await app.handle("GET", `/api/teams/${teamId}/seasons/season_missing/roster`, {
      headers: { cookie },
    });

    for (const response of [mismatched, missing]) {
      expect(response.status).toBe(404);
      expect(json(response)).toEqual({ error: "team not found" });
    }
  });

  it("requires authentication for both reads", async () => {
    const responses = [
      await app.handle("GET", "/api/teams"),
      await app.handle("GET", "/api/teams/missing/seasons/missing/roster"),
    ];

    for (const response of responses) {
      expect(response.status).toBe(401);
      expect(json(response)).toEqual({ error: "authentication required" });
    }
  });
});
