import type { Clock } from "./application-contracts";
import type { SessionService as Sessions } from "./application-contracts";
import { and, createTableSql, defineTable, dropTableSql, eq, inList, text } from "@lesto/db";
import type { BatchQuery, Db, InferRow } from "@lesto/db";
import type { MigrationEntry } from "@lesto/migrate";
import type { Context, Lesto } from "@lesto/web";
import {
  ageBandSchema,
  evaluatePolicy,
  strongestTeamRole,
  teamRoleCapabilities,
  seasonLessonAgeBandInputSchema,
  seasonSchema,
  teamSchema,
} from "@snackday/domain";
import type { AgeBand, Season } from "@snackday/domain";
import { z } from "zod";

import { accounts, authenticatedAdult, people } from "./identity";
import {
  abortUnless,
  actorOrganizationEvidence,
  authorizationContext,
  authorizedTeamOperationProof,
  proofGuard,
  rowUnchanged,
  runGuardedBatch,
} from "./authorization";
import type { SqlGuard } from "./authorization";
import { guardedOrChanged, retryGuardedWrite } from "./guarded-retry";
import { organizations } from "./organizations";
import { requestOrganizationId } from "../../tenant/tenant";
import type { HostHeaderSource } from "../../tenant/tenant";

const teamsV004 = defineTable("teams", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  status: text("status").notNull(),
  createdByPersonId: text("created_by_person_id")
    .notNull()
    .references(() => people.id),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const teams = defineTable("teams", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  status: text("status").notNull(),
  createdByPersonId: text("created_by_person_id")
    .notNull()
    .references(() => people.id),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organizations.id),
});

const seasonsV004 = defineTable("seasons", {
  id: text("id").primaryKey(),
  teamId: text("team_id")
    .notNull()
    .references(() => teams.id),
  label: text("label").notNull(),
  startDate: text("start_date").notNull(),
  endDate: text("end_date").notNull(),
  timeZone: text("time_zone").notNull(),
  status: text("status").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const seasons = defineTable("seasons", {
  id: text("id").primaryKey(),
  teamId: text("team_id")
    .notNull()
    .references(() => teams.id),
  label: text("label").notNull(),
  startDate: text("start_date").notNull(),
  endDate: text("end_date").notNull(),
  timeZone: text("time_zone").notNull(),
  lessonAgeBand: text("lesson_age_band"),
  status: text("status").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const createTeamsAndSeasons: MigrationEntry = {
  version: "004_create_teams_and_seasons",
  migration: {
    up: async (schema) => {
      await schema.execute(createTableSql(teamsV004, schema.dialect));
      await schema.execute(createTableSql(seasonsV004, schema.dialect));
      await schema.execute(
        "CREATE INDEX teams_created_by_person_id_idx ON teams (created_by_person_id)",
      );
      await schema.execute("CREATE INDEX seasons_team_id_idx ON seasons (team_id)");
    },
    down: async (schema) => {
      await schema.execute(dropTableSql(seasons));
      await schema.execute(dropTableSql(teams));
    },
  },
};

export const addSeasonLessonAgeBand: MigrationEntry = {
  version: "015_add_season_lesson_age_band",
  migration: {
    up: async (schema) => {
      await schema.execute("ALTER TABLE seasons ADD COLUMN lesson_age_band TEXT");
    },
    down: async (schema) => {
      await schema.execute("ALTER TABLE seasons DROP COLUMN lesson_age_band");
    },
  },
};

type SeasonRow = InferRow<typeof seasons>;

export function seasonLessonAgeBand(row: Pick<SeasonRow, "lessonAgeBand">): AgeBand | undefined {
  if (row.lessonAgeBand === null) return undefined;
  try {
    const parsed = ageBandSchema.safeParse(JSON.parse(row.lessonAgeBand));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function projectSeason(row: SeasonRow): Season {
  const { lessonAgeBand: _stored, ...season } = row;
  const band = seasonLessonAgeBand(row);
  return seasonSchema.parse(band === undefined ? season : { ...season, lessonAgeBand: band });
}

function storedLessonAgeBand(band: AgeBand | null): string | null {
  return band === null ? null : JSON.stringify({ min: band.min, max: band.max });
}

export async function writeSeasonLessonAgeBand(
  tx: Db,
  seasonId: string,
  band: AgeBand | null,
  clock: Clock,
): Promise<Season | undefined> {
  await tx
    .update(seasons)
    .set({
      lessonAgeBand: storedLessonAgeBand(band),
      updatedAt: new Date(clock()).toISOString(),
    })
    .where(and(eq(seasons.id, seasonId), eq(seasons.status, "active")))
    .run();
  const row = await tx
    .select()
    .from(seasons)
    .where(and(eq(seasons.id, seasonId), eq(seasons.status, "active")))
    .get();
  return row === undefined ? undefined : projectSeason(row);
}

// Adult team membership is TEAM-scoped, mirroring how team ownership itself is
// scoped (`teams.created_by_person_id`): the season-scoped roster table
// (`memberships` in roster.ts) binds participants to one season, while a row
// here binds an invited adult to the whole team. Rows are written when an
// invitation is accepted (invitations.ts, which also owns the migration) and
// read by the `teamAccess` seam below.
export const adultMemberships = defineTable("adult_memberships", {
  id: text("id").primaryKey(),
  teamId: text("team_id")
    .notNull()
    .references(() => teams.id),
  personId: text("person_id")
    .notNull()
    .references(() => people.id),
  role: text("role").notNull(),
  status: text("status").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export type TeamAccessLevel = "manage" | "read";

export type TeamRole = "owner" | "coach" | "adult";

/**
 * THE role → access rule, in exactly ONE place: owners and coaches manage team
 * operations, an adult may read, and an unknown role grants nothing. Ownership
 * is checked separately by `ownedActiveTeam`, so operational management never
 * implies permission to delegate another person's access.
 */
export function accessLevelForRole(role: string): TeamAccessLevel | undefined {
  const capabilities = teamRoleCapabilities(role);
  return capabilities.manage ? "manage" : capabilities.read ? "read" : undefined;
}
export function roleOutranks(role: string, held: string | undefined): boolean {
  return role !== held && strongestTeamRole(held === undefined ? [role] : [role, held]) === role;
}
export function grantedAccess(
  roles: readonly string[],
): { role: TeamRole; level: TeamAccessLevel } | undefined {
  const role = strongestTeamRole(roles);
  const level = role === undefined ? undefined : accessLevelForRole(role);
  return role === undefined || level === undefined ? undefined : { role, level };
}

export interface TeamScope {
  readonly teamId: string;
  readonly organizationId: string;
}

/**
 * THE team authorization seam: every team-scoped surface resolves the caller's
 * relationship to a team through this one helper (directly or via the
 * `manageableActiveTeam` / `readableActiveTeam` wrappers).
 *
 * - The CREATOR (`teams.created_by_person_id`) manages implicitly — creators
 *   may predate `adult_memberships` and never need a row.
 * - ACTIVE memberships are folded through `grantedAccess`: owners and coaches
 *   manage operations, adults read, and the strongest role wins.
 * - Everyone else — strangers, revoked or otherwise inactive memberships,
 *   unknown roles — resolves to undefined, and callers answer the same 404 a
 *   missing team gets: existence itself is never disclosed, never a 403.
 */
export async function teamAccess(tx: Db, scope: TeamScope, personId: string) {
  const evidence = await authorizationContext(tx, personId, {
    teamId: scope.teamId,
    organizationId: scope.organizationId,
  });
  if (evidence === undefined) return undefined;
  const permits = (permission: import("@snackday/domain").DomainPermission) =>
    evaluatePolicy(evidence.actor, permission, evidence.context).allowed;
  if (!permits("team.read")) return undefined;
  const capabilities = {
    read: true,
    manage: permits("team.operations.manage"),
    delegate: permits("memberships.manage"),
  };
  return {
    team: evidence.team,
    level: capabilities.manage ? ("manage" as const) : ("read" as const),
    capabilities,
    proof: evidence.proof,
  };
}

/** The team a request names, scoped to the request tenant's organization. */
export async function requestTeamScope(
  db: Db,
  request: HostHeaderSource,
  teamId: string,
): Promise<TeamScope> {
  return { teamId, organizationId: await requestOrganizationId(db, request) };
}

export async function manageableActiveTeam(tx: Db, scope: TeamScope, personId: string) {
  const access = await teamAccess(tx, scope, personId);
  return access?.capabilities.manage ? access.team : undefined;
}
export async function ownedActiveTeam(tx: Db, scope: TeamScope, personId: string) {
  const access = await teamAccess(tx, scope, personId);
  return access?.capabilities.delegate ? access.team : undefined;
}
export async function readableActiveTeam(tx: Db, scope: TeamScope, personId: string) {
  return (await teamAccess(tx, scope, personId))?.team;
}

export const createTeamInputSchema = z.strictObject({
  name: z.string().trim().min(1, "Team name is required."),
});

export const createSeasonInputSchema = z
  .strictObject({
    label: z.string().trim().min(1, "Season label is required."),
    startDate: z.iso.date(),
    endDate: z.iso.date(),
    timeZone: z.string().trim().min(1, "Time zone is required."),
  })
  .refine((season) => season.endDate >= season.startDate, {
    message: "End date must not precede start date",
    path: ["endDate"],
  });

const unauthorized = { error: "authentication required" } as const;
const notFound = { error: "team not found" } as const;
const adultMemberNotFound = { error: "adult team member not found" } as const;
const ownerRoleCannotChange = { error: "team owner role cannot change" } as const;

export function projectTeam(row: {
  id: string;
  name: string;
  status: string;
  createdAt: string;
  updatedAt: string;
}) {
  return teamSchema.parse({
    id: row.id,
    name: row.name,
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

const organizationNotFound = { error: "organization not found" } as const;

async function createTeam(c: Context<"/api/teams">, db: Db, sessions: Sessions, clock: Clock) {
  const identity = await authenticatedAdult(db, sessions, c.header("cookie"));
  if (identity === undefined) return c.json(unauthorized, 401);

  const input = c.valid(createTeamInputSchema);
  const organizationId = await requestOrganizationId(db, c);
  const outcome = await retryGuardedWrite(
    identity,
    () => authenticatedAdult(db, sessions, c.header("cookie")),
    async (actor) => {
      const evidence = await actorOrganizationEvidence(db, actor.person.id, organizationId);
      if (!evidence.ok) return evidence.refusal;
      const now = new Date(clock()).toISOString();
      const row = {
        id: `team_${crypto.randomUUID()}`,
        name: input.name,
        status: "active",
        createdByPersonId: actor.person.id,
        createdAt: now,
        updatedAt: now,
        organizationId,
      };
      const changed = await guardedOrChanged(() =>
        runGuardedBatch(db, proofGuard(evidence.proof), [db.insert(teams).values(row)]),
      );
      return changed ?? row;
    },
  );

  if (!outcome.done || outcome.value === "actor_inactive") return c.json(unauthorized, 401);
  if (outcome.value === "organization_inactive") return c.json(organizationNotFound, 404);
  return c.json({ team: projectTeam(outcome.value) }, 201);
}

async function createSeason(
  c: Context<"/api/teams/:teamId/seasons">,
  db: Db,
  sessions: Sessions,
  clock: Clock,
) {
  const identity = await authenticatedAdult(db, sessions, c.header("cookie"));
  if (identity === undefined) return c.json(unauthorized, 401);

  const input = c.valid(createSeasonInputSchema);
  const scope = await requestTeamScope(db, c, c.param("teamId"));
  const outcome = await retryGuardedWrite(
    identity,
    () => authenticatedAdult(db, sessions, c.header("cookie")),
    async (actor) => {
      const access = await teamAccess(db, scope, actor.person.id);
      if (access === undefined || !access.capabilities.manage) return "no-team" as const;

      const now = new Date(clock()).toISOString();
      const row: SeasonRow = {
        id: `season_${crypto.randomUUID()}`,
        teamId: access.team.id,
        label: input.label,
        startDate: input.startDate,
        endDate: input.endDate,
        timeZone: input.timeZone,
        lessonAgeBand: null,
        status: "active",
        createdAt: now,
        updatedAt: now,
      };
      const changed = await guardedOrChanged(() =>
        runGuardedBatch(db, proofGuard(access.proof), [db.insert(seasons).values(row)]),
      );
      return changed ?? projectSeason(row);
    },
  );

  if (!outcome.done) {
    return outcome.kind === "unauthenticated" ? c.json(unauthorized, 401) : c.json(notFound, 404);
  }
  return outcome.value === "no-team"
    ? c.json(notFound, 404)
    : c.json({ season: outcome.value }, 201);
}

async function readTeam(c: Context<"/api/teams/:teamId">, db: Db, sessions: Sessions) {
  const identity = await authenticatedAdult(db, sessions, c.header("cookie"));
  if (identity === undefined) return c.json(unauthorized, 401);

  const team = await readableActiveTeam(
    db,
    await requestTeamScope(db, c, c.param("teamId")),
    identity.person.id,
  );
  if (team === undefined) return c.json(notFound, 404);

  const seasonRows = await db
    .select()
    .from(seasons)
    .where(and(eq(seasons.teamId, team.id), eq(seasons.status, "active")))
    .orderBy(seasons.startDate, "asc")
    .all();
  seasonRows.sort(
    (left, right) =>
      left.startDate.localeCompare(right.startDate) || left.id.localeCompare(right.id),
  );

  return c.json({
    team: projectTeam(team),
    seasons: seasonRows.map((season) => projectSeason(season)),
  });
}

const seasonNotFound = { error: "season not found" } as const;
const seasonLessonsManageRequired = { error: "team owner permission required" } as const;

async function setSeasonLessonAgeBand(
  c: Context<"/api/teams/:teamId/seasons/:seasonId/lesson-age-band">,
  db: Db,
  sessions: Sessions,
  clock: Clock,
) {
  const identity = await authenticatedAdult(db, sessions, c.header("cookie"));
  if (identity === undefined) return c.json(unauthorized, 401);

  const input = c.valid(seasonLessonAgeBandInputSchema);
  const scope = await requestTeamScope(db, c, c.param("teamId"));
  const result = await retryGuardedWrite(
    identity,
    () => authenticatedAdult(db, sessions, c.header("cookie")),
    async (actor) => {
      const access = await teamAccess(db, scope, actor.person.id);
      if (access === undefined) return "no-team" as const;
      const season = await db
        .select()
        .from(seasons)
        .where(
          and(
            eq(seasons.id, c.param("seasonId")),
            eq(seasons.teamId, access.team.id),
            eq(seasons.status, "active"),
          ),
        )
        .get();
      if (season === undefined) return "no-season" as const;
      const seasonProof = await authorizedTeamOperationProof(
        db,
        actor.person.id,
        "season.lessons.manage",
        {
          teamId: access.team.id,
          seasonId: season.id,
          organizationId: scope.organizationId,
        },
      );
      if (seasonProof === undefined) return "forbidden" as const;

      const written = {
        lessonAgeBand: storedLessonAgeBand(input.lessonAgeBand),
        updatedAt: new Date(clock()).toISOString(),
      };
      const changed = await guardedOrChanged(() =>
        runGuardedBatch(db, proofGuard(access.proof, seasonProof), [
          db
            .update(seasons)
            .set(written)
            .where(and(eq(seasons.id, season.id), eq(seasons.status, "active"))),
        ]),
      );
      return changed ?? projectSeason({ ...season, ...written });
    },
  );

  if (!result.done) {
    return result.kind === "unauthenticated" ? c.json(unauthorized, 401) : c.json(notFound, 404);
  }
  const outcome = result.value;
  if (outcome === "no-team") return c.json(notFound, 404);
  if (outcome === "no-season") return c.json(seasonNotFound, 404);
  if (outcome === "forbidden") return c.json(seasonLessonsManageRequired, 403);
  return c.json({ season: outcome });
}

/** Bound per membership check statement: five parameters a row keeps each statement under D1's 100. */
const MEMBERSHIP_CHECKS_PER_STATEMENT = 15;

function chunked<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    chunks.push(items.slice(start, start + size));
  }
  return chunks;
}

/**
 * The member's state as a role change read it, checked before its update in
 * the same batch: the same active memberships with the same roles and no other
 * active one, and for a grant the same active person and account.
 */
function memberStateChecks(
  teamId: string,
  personId: string,
  rows: readonly InferRow<typeof adultMemberships>[],
  targetIdentity: readonly SqlGuard[],
): BatchQuery<unknown>[] {
  const activeCount: SqlGuard = {
    sql: "(SELECT COUNT(*) FROM adult_memberships WHERE adult_memberships.team_id = ? AND adult_memberships.person_id = ? AND adult_memberships.status = ?) = ?",
    params: [teamId, personId, "active", rows.length],
  };
  const pinned = rows.map((row) =>
    rowUnchanged("adult_memberships", {
      id: row.id,
      team_id: row.teamId,
      person_id: row.personId,
      role: row.role,
      status: row.status,
    }),
  );
  return [
    abortUnless(proofGuard([activeCount, ...targetIdentity])),
    ...chunked(pinned, MEMBERSHIP_CHECKS_PER_STATEMENT).map((chunk) =>
      abortUnless(proofGuard(chunk)),
    ),
  ];
}

async function setCoCoachRole(
  c: Context<
    | "/api/teams/:teamId/adult-members/:personId/co-coach/grant"
    | "/api/teams/:teamId/adult-members/:personId/co-coach/revoke"
  >,
  db: Db,
  sessions: Sessions,
  role: "coach" | "adult",
  clock: Clock,
) {
  const identity = await authenticatedAdult(db, sessions, c.header("cookie"));
  if (identity === undefined) return c.json(unauthorized, 401);

  const scope = await requestTeamScope(db, c, c.param("teamId"));
  const memberId = c.param("personId");
  const result = await retryGuardedWrite(
    identity,
    () => authenticatedAdult(db, sessions, c.header("cookie")),
    async (actor) => {
      const access = await teamAccess(db, scope, actor.person.id);
      if (access === undefined || !access.capabilities.delegate) return "no-team" as const;
      const team = access.team;
      if (team.createdByPersonId === memberId) return "owner" as const;

      const targetIdentity: SqlGuard[] = [];
      if (role === "coach") {
        const targetPerson = await db
          .select()
          .from(people)
          .where(and(eq(people.id, memberId), eq(people.status, "active")))
          .get();
        const targetAccount = await db
          .select()
          .from(accounts)
          .where(and(eq(accounts.personId, memberId), eq(accounts.status, "active")))
          .get();
        if (targetPerson === undefined || targetAccount === undefined) return "no-member" as const;
        targetIdentity.push(
          rowUnchanged("people", { id: targetPerson.id, status: targetPerson.status }),
          rowUnchanged("accounts", {
            id: targetAccount.id,
            person_id: targetAccount.personId,
            status: targetAccount.status,
          }),
        );
      }

      const rows = await db
        .select()
        .from(adultMemberships)
        .where(
          and(
            eq(adultMemberships.teamId, team.id),
            eq(adultMemberships.personId, memberId),
            eq(adultMemberships.status, "active"),
          ),
        )
        .all();
      const held = grantedAccess(rows.map((membership) => membership.role));
      if (held === undefined) return "no-member" as const;
      if (held.role === "owner") return "owner" as const;

      const now = new Date(clock()).toISOString();
      const changed = await guardedOrChanged(() =>
        runGuardedBatch(db, proofGuard(access.proof), [
          ...memberStateChecks(team.id, memberId, rows, targetIdentity),
          db
            .update(adultMemberships)
            .set({ role, updatedAt: now })
            .where(
              and(
                eq(adultMemberships.teamId, team.id),
                eq(adultMemberships.personId, memberId),
                eq(adultMemberships.status, "active"),
                inList(adultMemberships.role, ["adult", "coach"]),
              ),
            ),
        ]),
      );
      return changed ?? { personId: memberId, role };
    },
  );

  if (!result.done) {
    return result.kind === "unauthenticated" ? c.json(unauthorized, 401) : c.json(notFound, 404);
  }
  const outcome = result.value;
  if (outcome === "no-team") return c.json(notFound, 404);
  if (outcome === "no-member") return c.json(adultMemberNotFound, 404);
  if (outcome === "owner") return c.json(ownerRoleCannotChange, 409);
  return c.json({ membership: { ...outcome, status: "active" as const } });
}

export function registerTeamRoutes(
  app: Lesto,
  db: Db,
  sessions: Sessions,
  clock: Clock = Date.now,
) {
  return app
    .post("/api/teams", (c) => createTeam(c, db, sessions, clock))
    .post("/api/teams/:teamId/seasons", (c) => createSeason(c, db, sessions, clock))
    .put("/api/teams/:teamId/seasons/:seasonId/lesson-age-band", (c) =>
      setSeasonLessonAgeBand(c, db, sessions, clock),
    )
    .post("/api/teams/:teamId/adult-members/:personId/co-coach/grant", (c) =>
      setCoCoachRole(c, db, sessions, "coach", clock),
    )
    .post("/api/teams/:teamId/adult-members/:personId/co-coach/revoke", (c) =>
      setCoCoachRole(c, db, sessions, "adult", clock),
    )
    .get("/api/teams/:teamId", (c) => readTeam(c, db, sessions));
}
