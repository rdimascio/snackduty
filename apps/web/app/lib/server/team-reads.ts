import type { Clock, SessionService as Sessions } from "./application-contracts";
import { and, eq, inList } from "@lesto/db";
import type { Db } from "@lesto/db";
import type { Context, Lesto } from "@lesto/web";
import { rosterResponseSchema, teamDirectorySchema } from "@snackday/domain";

import { authenticatedAdult, people } from "./identity";
import { authorizeTeamOperation } from "./authorization";
import { readInChunks } from "./chunked-read";
import { invitations, projectedInvitationStatus } from "./invitations";
import {
  activeSeasonParticipantRows,
  guardianRelationships,
  projectGuardian,
  projectParticipant,
} from "./roster";
import {
  adultMemberships,
  projectSeason,
  projectTeam,
  requestTeamScope,
  seasons,
  teamAccess,
  teams,
} from "./teams";
import type { TeamAccessLevel, TeamScope } from "./teams";
import { requestOrganizationId } from "../../tenant/tenant";

const unauthorized = { error: "authentication required" } as const;
const teamNotFound = { error: "team not found" } as const;

// Every person referenced by a roster row exists by foreign key; a miss here is
// data corruption, surfaced as a plain 500 with no child data in the message.
function requirePerson<T>(peopleById: Map<string, T>, personId: string): T {
  const person = peopleById.get(personId);
  if (person === undefined) throw new Error("Roster person record is missing.");
  return person;
}

// The one team-list projection: `GET /api/teams` AND the /app page loader both
// read through here, so the page and the API cannot drift. A team is listed
// when the person CREATED it or holds an ACTIVE adult membership on it, and
// each entry carries its access level — "manage" for creators, owners, and
// coaches, "read" for adult-role members — so surfaces can render read-only
// versus management affordances without re-deriving authorization.
export async function listAccessibleTeams(db: Db, personId: string, organizationId: string) {
  const createdRows = await db
    .select()
    .from(teams)
    .where(
      and(
        eq(teams.createdByPersonId, personId),
        eq(teams.status, "active"),
        eq(teams.organizationId, organizationId),
      ),
    )
    .all();

  const membershipRows = await db
    .select()
    .from(adultMemberships)
    .where(and(eq(adultMemberships.personId, personId), eq(adultMemberships.status, "active")))
    .all();
  const createdIds = new Set(createdRows.map((team) => team.id));
  const memberTeamIds = [...new Set(membershipRows.map((membership) => membership.teamId))].filter(
    (teamId) => !createdIds.has(teamId),
  );
  const memberRows =
    memberTeamIds.length === 0
      ? []
      : await db
          .select()
          .from(teams)
          .where(
            and(
              inList(teams.id, memberTeamIds),
              eq(teams.status, "active"),
              eq(teams.organizationId, organizationId),
            ),
          )
          .all();

  const authorized = [];
  for (const candidate of [...createdRows, ...memberRows]) {
    const access = await teamAccess(db, { teamId: candidate.id, organizationId }, personId);
    if (access !== undefined) authorized.push(access);
  }
  const accessByTeamId = new Map(authorized.map((access) => [access.team.id, access]));
  const teamRows = authorized.map((access) => access.team);
  teamRows.sort(
    (left, right) =>
      left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
  );

  const seasonRows =
    teamRows.length === 0
      ? []
      : await db
          .select()
          .from(seasons)
          .where(
            and(
              inList(
                seasons.teamId,
                teamRows.map((team) => team.id),
              ),
              eq(seasons.status, "active"),
            ),
          )
          .all();
  seasonRows.sort(
    (left, right) =>
      left.startDate.localeCompare(right.startDate) || left.id.localeCompare(right.id),
  );

  return teamRows.map((team) => ({
    team: projectTeam(team),
    seasons: seasonRows
      .filter((season) => season.teamId === team.id)
      .map((season) => projectSeason(season)),
    // Every listed team has an entry by construction; "read" is the
    // never-granting-more fallback the types demand.
    access: accessByTeamId.get(team.id)?.level ?? "read",
    capabilities: accessByTeamId.get(team.id)?.capabilities ?? {
      read: false,
      manage: false,
      delegate: false,
    },
  }));
}

async function listTeams(c: Context<"/api/teams">, db: Db, sessions: Sessions) {
  const identity = await authenticatedAdult(db, sessions, c.header("cookie"));
  if (identity === undefined) return c.json(unauthorized, 401);

  return c.json(
    teamDirectorySchema.parse({
      teams: await listAccessibleTeams(db, identity.person.id, await requestOrganizationId(db, c)),
    }),
  );
}

function activeGuardianEdges(db: Db, participantIds: string[], guardianPersonId?: string) {
  return readInChunks(participantIds, (chunk) =>
    db
      .select()
      .from(guardianRelationships)
      .where(
        and(
          inList(guardianRelationships.participantId, chunk),
          eq(guardianRelationships.status, "active"),
          ...(guardianPersonId === undefined
            ? []
            : [eq(guardianRelationships.guardianPersonId, guardianPersonId)]),
        ),
      )
      .all(),
  );
}

/** Per-child invitation state, as the roster projection reports it. */
interface GuardianInvitationCounts {
  pending: number;
  expired: number;
  accepted: number;
}

function emptyInvitationCounts(): GuardianInvitationCounts {
  return { pending: 0, expired: 0, accepted: 0 };
}

/**
 * How many guardian invitations each child on this roster has out, by the state
 * a READER is shown — pending, expired (pending past its expiry: the same rule
 * the invitation list and the accept path apply), or accepted.
 *
 * COUNTS ONLY, on purpose. The invitation row carries two things this projection
 * must never surface: the invitee LABEL (the inviter's own wording, which
 * routinely quotes a child — "Maya's dad") and the token that reaches the
 * invitation list. A manager gets what they need here ("this child still has
 * nobody accepted") and reads the labelled list through the owner-scoped
 * invitations endpoint, which authorizes with `ownedActiveTeam`.
 *
 * Revoked invitations are deliberately not counted: a withdrawn invitation is
 * not a state of the child's roster entry.
 */
async function guardianInvitationCounts(
  db: Db,
  teamId: string,
  participantIds: string[],
  clock: Clock,
): Promise<Map<string, GuardianInvitationCounts>> {
  const counts = new Map<string, GuardianInvitationCounts>(
    participantIds.map((participantId) => [participantId, emptyInvitationCounts()] as const),
  );
  const rows = await readInChunks(participantIds, (chunk) =>
    db
      .select()
      .from(invitations)
      .where(and(eq(invitations.teamId, teamId), inList(invitations.participantId, chunk)))
      .all(),
  );

  const nowIso = new Date(clock()).toISOString();
  for (const row of rows) {
    const bucket = row.participantId === null ? undefined : counts.get(row.participantId);
    if (bucket === undefined) continue;

    const status = projectedInvitationStatus(row, nowIso);
    if (status === "pending") bucket.pending += 1;
    else if (status === "expired") bucket.expired += 1;
    else if (status === "accepted") bucket.accepted += 1;
  }

  return counts;
}

export interface RosterViewer {
  readonly personId: string;
  readonly access: TeamAccessLevel;
}

type ParticipantProjection = ReturnType<typeof projectParticipant>;

/** The stable roster DTO. Empty guardians keep existing mobile decoders valid. */
export type RosterEntry = Omit<ParticipantProjection, "birthDate"> & {
  readonly birthDate?: ParticipantProjection["birthDate"];
  readonly guardians: readonly ReturnType<typeof projectGuardian>[];
  readonly guardianInvitations?: GuardianInvitationCounts;
};

/**
 * The one privacy-aware roster projection: the roster API and /app page loader
 * both read through here after deriving `viewer` on the server. Managers may
 * inspect every child's private fields. A read-only adult gets the minimal
 * player list, except that an ACTIVE guardian edge carrying participant.read
 * restores the private fields for that guardian's own child.
 *
 * The narrower reader path also limits the guardian and invitation queries to
 * those authorized participant ids, so another child's private rows are never
 * loaded merely to remove them from the response later.
 */
export async function loadRoster(
  db: Db,
  scope: TeamScope,
  seasonId: string,
  viewer: RosterViewer,
  clock: Clock = Date.now,
): Promise<RosterEntry[]> {
  // A caller-supplied or cached access hint is never a privacy boundary.
  const { teamId, organizationId } = scope;
  if (
    !(await authorizeTeamOperation(db, viewer.personId, "roster.read", {
      teamId,
      seasonId,
      organizationId,
    }))
  )
    return [];
  const participantRows = await activeSeasonParticipantRows(db, teamId, seasonId);
  if (participantRows.length === 0) return [];

  const participantIds = participantRows.map((participant) => participant.id);
  const readableParticipantIds = new Set<string>();
  for (const participantId of participantIds) {
    if (
      await authorizeTeamOperation(db, viewer.personId, "participant.read", {
        teamId,
        seasonId,
        participantId,
        organizationId,
      })
    )
      readableParticipantIds.add(participantId);
  }
  const privateParticipantIds = [...readableParticipantIds];
  const guardianRows =
    privateParticipantIds.length === 0 ? [] : await activeGuardianEdges(db, privateParticipantIds);
  const personRows = await readInChunks(
    [
      ...participantRows.map((participant) => participant.personId),
      ...guardianRows.map((guardian) => guardian.guardianPersonId),
    ],
    (chunk) => db.select().from(people).where(inList(people.id, chunk)).all(),
  );
  const peopleById = new Map(personRows.map((person) => [person.id, person] as const));
  const invitationCounts =
    privateParticipantIds.length === 0
      ? new Map<string, GuardianInvitationCounts>()
      : await guardianInvitationCounts(db, teamId, privateParticipantIds, clock);

  const roster = participantRows.map((participant): RosterEntry => {
    const projected = projectParticipant(
      participant,
      requirePerson(peopleById, participant.personId),
    );
    if (!readableParticipantIds.has(participant.id)) {
      const { birthDate: _privateBirthDate, ...minimal } = projected;
      return { ...minimal, guardians: [] };
    }

    const guardians = guardianRows
      .filter((guardian) => guardian.participantId === participant.id)
      .map((guardian) =>
        projectGuardian(guardian, requirePerson(peopleById, guardian.guardianPersonId)),
      );
    guardians.sort(
      (left, right) =>
        left.displayName.localeCompare(right.displayName) ||
        left.guardianId.localeCompare(right.guardianId),
    );

    return {
      ...projected,
      guardians,
      guardianInvitations:
        invitationCounts.get(participant.id) ??
        (emptyInvitationCounts() as GuardianInvitationCounts),
    };
  });
  roster.sort(
    (left, right) =>
      left.displayName.localeCompare(right.displayName) ||
      left.participantId.localeCompare(right.participantId),
  );

  return roster;
}

async function readRoster(
  c: Context<"/api/teams/:teamId/seasons/:seasonId/roster">,
  db: Db,
  sessions: Sessions,
  clock: Clock,
) {
  const identity = await authenticatedAdult(db, sessions, c.header("cookie"));
  if (identity === undefined) return c.json(unauthorized, 401);

  const scope = await requestTeamScope(db, c, c.param("teamId"));
  const access = await teamAccess(db, scope, identity.person.id);
  if (access === undefined) return c.json(teamNotFound, 404);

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
  if (season === undefined) return c.json(teamNotFound, 404);

  return c.json(
    rosterResponseSchema.parse({
      roster: await loadRoster(
        db,
        scope,
        season.id,
        {
          personId: identity.person.id,
          access: access.level,
        },
        clock,
      ),
    }),
  );
}

export function registerTeamReadRoutes(
  app: Lesto,
  db: Db,
  sessions: Sessions,
  clock: Clock = Date.now,
) {
  return app
    .get("/api/teams", (c) => listTeams(c, db, sessions))
    .get("/api/teams/:teamId/seasons/:seasonId/roster", (c) => readRoster(c, db, sessions, clock));
}
