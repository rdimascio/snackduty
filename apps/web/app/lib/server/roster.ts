import type { Clock, SessionService as Sessions } from "./application-contracts";
import { and, createTableSql, defineTable, dropTableSql, eq, inList, text } from "@lesto/db";
import type { Db, InferRow } from "@lesto/db";
import type { MigrationEntry } from "@lesto/migrate";
import type { Context, Lesto } from "@lesto/web";
import { guardianRelationshipSchema, participantSchema, personSchema } from "@snackday/domain";
import { z } from "zod";

import { proofGuard, rowUnchanged, runGuardedBatch } from "./authorization";
import type { EvidenceProof, SqlGuard } from "./authorization";
import { guardedOrChanged, retryGuardedWrite } from "./guarded-retry";
import { authenticatedAdult, people } from "./identity";
import { childIdentityKey, sameDisplayName, storedChildIdentityKey } from "./people-identity";
import { guardianNameKey, isRosterNameKeyConflict } from "./roster-name-keys";
import { requestTeamScope, seasons, teamAccess, teams } from "./teams";
import type { TeamScope } from "./teams";
import { requestOrganizationId } from "../../tenant/tenant";

export const participants = defineTable("participants", {
  id: text("id").primaryKey(),
  personId: text("person_id")
    .notNull()
    .references(() => people.id),
  birthDate: text("birth_date"),
  status: text("status").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

const guardianRelationshipColumnsV005 = {
  id: text("id").primaryKey(),
  guardianPersonId: text("guardian_person_id")
    .notNull()
    .references(() => people.id),
  participantId: text("participant_id")
    .notNull()
    .references(() => participants.id),
  relationship: text("relationship").notNull(),
  status: text("status").notNull(),
  permissions: text("permissions").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
};
const guardianRelationshipsV005 = defineTable(
  "guardian_relationships",
  guardianRelationshipColumnsV005,
);

export const guardianRelationships = defineTable("guardian_relationships", {
  ...guardianRelationshipColumnsV005,
  /** `storedGuardianNameKey` digest (people-identity.ts); null on an account-bound link. */
  guardianNameKey: text("guardian_name_key"),
});

const membershipColumnsV005 = {
  id: text("id").primaryKey(),
  teamId: text("team_id")
    .notNull()
    .references(() => teams.id),
  seasonId: text("season_id")
    .notNull()
    .references(() => seasons.id),
  memberKind: text("member_kind").notNull(),
  memberPersonId: text("member_person_id").references(() => people.id),
  memberParticipantId: text("member_participant_id").references(() => participants.id),
  status: text("status").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
};
const membershipsV005 = defineTable("memberships", membershipColumnsV005);

export const memberships = defineTable("memberships", {
  ...membershipColumnsV005,
  /** `storedChildIdentityKey` digest (people-identity.ts); null on an adult membership. */
  childIdentityKey: text("child_identity_key"),
});

export const createRoster: MigrationEntry = {
  version: "005_create_roster",
  migration: {
    up: async (schema) => {
      await schema.execute(createTableSql(participants, schema.dialect));
      await schema.execute(createTableSql(guardianRelationshipsV005, schema.dialect));
      await schema.execute(createTableSql(membershipsV005, schema.dialect));
      await schema.execute(
        "CREATE INDEX guardian_relationships_participant_id_idx ON guardian_relationships (participant_id)",
      );
      await schema.execute(
        "CREATE INDEX memberships_team_id_season_id_idx ON memberships (team_id, season_id)",
      );
    },
    down: async (schema) => {
      await schema.execute(dropTableSql(membershipsV005));
      await schema.execute(dropTableSql(guardianRelationshipsV005));
      await schema.execute(dropTableSql(participants));
    },
  },
};

/**
 * What a guardian gets when nobody says otherwise — one constant, shared by the
 * manual attach path, roster import, and invitation acceptance, so the three
 * cannot drift into granting different things for the same relationship.
 */
export const DEFAULT_GUARDIAN_PERMISSIONS = ["participant.read", "participant.manage"] as const;

export const addParticipantInputSchema = z.strictObject({
  displayName: z.string().trim().min(1, "Participant display name is required."),
  birthDate: z.iso.date().optional(),
});

export const attachGuardianInputSchema = z.strictObject({
  displayName: z.string().trim().min(1, "Guardian display name is required."),
  relationship: guardianRelationshipSchema.shape.relationship,
  permissions: guardianRelationshipSchema.shape.permissions.default([
    ...DEFAULT_GUARDIAN_PERMISSIONS,
  ]),
});

const unauthorized = { error: "authentication required" } as const;
const teamNotFound = { error: "team not found" } as const;
const participantNotFound = { error: "participant not found" } as const;
const guardianAlreadyAttached = { error: "guardian already attached" } as const;
const participantAlreadyRostered = { error: "participant already rostered" } as const;

interface PersonRow {
  id: string;
  displayName: string;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export function projectParticipant(
  row: {
    id: string;
    personId: string;
    birthDate: string | null;
    status: string;
    createdAt: string;
    updatedAt: string;
  },
  person: PersonRow,
) {
  const participant = participantSchema.parse({
    id: row.id,
    personId: row.personId,
    ...(row.birthDate === null ? {} : { birthDate: row.birthDate }),
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });

  return {
    participantId: participant.id,
    displayName: personSchema.parse(person).displayName,
    ...(participant.birthDate === undefined ? {} : { birthDate: participant.birthDate }),
    status: participant.status,
  };
}

export function projectGuardian(
  row: {
    id: string;
    guardianPersonId: string;
    participantId: string;
    relationship: string;
    status: string;
    permissions: string;
    createdAt: string;
    updatedAt: string;
  },
  person: PersonRow,
) {
  const edge = guardianRelationshipSchema.parse({
    id: row.id,
    guardianPersonId: row.guardianPersonId,
    participantId: row.participantId,
    relationship: row.relationship,
    status: row.status,
    permissions: JSON.parse(row.permissions) as unknown,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });

  return {
    guardianId: edge.id,
    displayName: personSchema.parse(person).displayName,
    relationship: edge.relationship,
    permissions: edge.permissions,
    status: edge.status,
  };
}

const ACTIVE = "active";

function activePersonRow(displayName: string, now: string): InferRow<typeof people> {
  return {
    id: `person_${crypto.randomUUID()}`,
    displayName,
    status: ACTIVE,
    createdAt: now,
    updatedAt: now,
  };
}

/** The rows that put one child on one season's roster, built before any write. */
export interface RosteredChildRows {
  readonly person: InferRow<typeof people>;
  readonly participant: InferRow<typeof participants>;
  readonly membership: InferRow<typeof memberships>;
}

/**
 * One child on one season's roster: the Person, the Participant, and the
 * season membership that puts them on the roster. THE one place a child record
 * is built — the single-add endpoint and the CSV import both go through here,
 * so "a child is a Person with no Account and no email" is enforced once: it
 * builds a `people` row and never an `accounts` row.
 */
export function rosteredChildRows(
  target: { readonly teamId: string; readonly seasonId: string },
  input: { readonly displayName: string; readonly birthDate?: string | undefined },
  childKey: string,
  now: string,
): RosteredChildRows {
  const person = activePersonRow(input.displayName, now);
  const participant: InferRow<typeof participants> = {
    id: `participant_${crypto.randomUUID()}`,
    personId: person.id,
    birthDate: input.birthDate ?? null,
    status: ACTIVE,
    createdAt: now,
    updatedAt: now,
  };
  const membership: InferRow<typeof memberships> = {
    id: `membership_${crypto.randomUUID()}`,
    teamId: target.teamId,
    seasonId: target.seasonId,
    memberKind: "participant",
    memberPersonId: null,
    memberParticipantId: participant.id,
    childIdentityKey: childKey,
    status: ACTIVE,
    createdAt: now,
    updatedAt: now,
  };
  return { person, participant, membership };
}

/** The rows that attach one placeholder guardian to one child. */
export interface PlaceholderGuardianRows {
  readonly person: InferRow<typeof people>;
  readonly edge: InferRow<typeof guardianRelationships>;
}

/**
 * One guardian on one child, with the placeholder Person that carries their
 * name. THE one place a guardian edge is built from a typed-in name (the manual
 * endpoint and the CSV import); invitation acceptance writes its own edge
 * because it binds an EXISTING adult identity instead of a placeholder.
 */
export async function placeholderGuardianRows(
  participantId: string,
  input: {
    readonly displayName: string;
    readonly relationship: string;
    readonly permissions: readonly string[];
  },
  now: string,
): Promise<PlaceholderGuardianRows> {
  const person = activePersonRow(input.displayName, now);
  const edge: InferRow<typeof guardianRelationships> = {
    id: `guardian_relationship_${crypto.randomUUID()}`,
    guardianPersonId: person.id,
    participantId,
    relationship: input.relationship,
    guardianNameKey: await guardianNameKey({ displayName: person.displayName, hasAccount: false }),
    status: ACTIVE,
    permissions: JSON.stringify(input.permissions),
    createdAt: now,
    updatedAt: now,
  };
  return { person, edge };
}

/**
 * The stored child keys (`memberships.child_identity_key`) of every active
 * participant membership in one season: exactly the rows the child key's
 * UNIQUE index compares a new membership against.
 */
export async function activeSeasonChildKeys(db: Db, seasonId: string): Promise<Set<string>> {
  const rows = await db
    .select()
    .from(memberships)
    .where(
      and(
        eq(memberships.seasonId, seasonId),
        eq(memberships.memberKind, "participant"),
        eq(memberships.status, ACTIVE),
      ),
    )
    .all();
  return new Set(
    rows.map((row) => row.childIdentityKey).filter((key): key is string => key !== null),
  );
}

/**
 * The team and season a roster write targets when the adult manages that team,
 * with the evidence its guarded batch carries; undefined answers the same 404
 * a missing team gets.
 */
export async function manageableSeason(
  db: Db,
  scope: TeamScope & { readonly seasonId: string },
  personId: string,
) {
  const access = await teamAccess(db, scope, personId);
  if (access === undefined || !access.capabilities.manage) return undefined;

  const season = await db
    .select()
    .from(seasons)
    .where(and(eq(seasons.id, scope.seasonId), eq(seasons.teamId, access.team.id)))
    .get();
  if (season === undefined) return undefined;

  const seasonProof: EvidenceProof = [
    rowUnchanged("seasons", { id: season.id, team_id: season.teamId, status: season.status }),
  ];
  return { team: access.team, season, proofs: [access.proof, seasonProof] as const };
}

/**
 * Every child already on one season's roster, keyed by the shared child-identity
 * rule (people-identity.ts). The roster import's duplicate-in-roster verdict is
 * a lookup in this set — and because the commit rebuilds it inside its own
 * transaction, replaying a commit finds every child it created last time.
 */
export async function seasonChildIdentityKeys(
  tx: Db,
  teamId: string,
  seasonId: string,
): Promise<Set<string>> {
  const participantRows = await activeSeasonParticipantRows(tx, teamId, seasonId);
  if (participantRows.length === 0) return new Set();

  const personRows = await tx
    .select()
    .from(people)
    .where(
      inList(
        people.id,
        participantRows.map((participant) => participant.personId),
      ),
    )
    .all();
  const peopleById = new Map(personRows.map((person) => [person.id, person] as const));

  const keys = new Set<string>();
  for (const participant of participantRows) {
    const person = peopleById.get(participant.personId);
    if (person === undefined) continue;
    keys.add(
      childIdentityKey({ displayName: person.displayName, birthDate: participant.birthDate }),
    );
  }

  return keys;
}

/**
 * The ACTIVE participants rostered on one team's season. The roster read
 * projection (team-reads.ts) and the import's duplicate check both start here,
 * so "who is on this roster" has one answer.
 */
export async function activeSeasonParticipantRows(tx: Db, teamId: string, seasonId: string) {
  const membershipRows = await tx
    .select()
    .from(memberships)
    .where(
      and(
        eq(memberships.teamId, teamId),
        eq(memberships.seasonId, seasonId),
        eq(memberships.memberKind, "participant"),
        eq(memberships.status, "active"),
      ),
    )
    .all();
  const memberParticipantIds = membershipRows
    .map((membership) => membership.memberParticipantId)
    .filter((participantId): participantId is string => participantId !== null);
  if (memberParticipantIds.length === 0) return [];

  return tx
    .select()
    .from(participants)
    .where(and(inList(participants.id, memberParticipantIds), eq(participants.status, "active")))
    .all();
}

async function addParticipant(
  c: Context<"/api/teams/:teamId/seasons/:seasonId/participants">,
  db: Db,
  sessions: Sessions,
  clock: Clock,
) {
  const identity = await authenticatedAdult(db, sessions, c.header("cookie"));
  if (identity === undefined) return c.json(unauthorized, 401);

  const input = c.valid(addParticipantInputSchema);
  const scope = {
    ...(await requestTeamScope(db, c, c.param("teamId"))),
    seasonId: c.param("seasonId"),
  };
  const childKey = await storedChildIdentityKey(input);
  let lostKeyRace = false;
  const result = await retryGuardedWrite(
    identity,
    () => authenticatedAdult(db, sessions, c.header("cookie")),
    async (actor) => {
      lostKeyRace = false;
      const target = await manageableSeason(db, scope, actor.person.id);
      if (target === undefined) return null;
      if ((await activeSeasonChildKeys(db, target.season.id)).has(childKey)) {
        return "duplicate" as const;
      }

      const child = rosteredChildRows(
        { teamId: target.team.id, seasonId: target.season.id },
        input,
        childKey,
        new Date(clock()).toISOString(),
      );
      const changed = await guardedOrChanged(
        () =>
          runGuardedBatch(db, proofGuard(...target.proofs), [
            db.insert(people).values(child.person),
            db.insert(participants).values(child.participant),
            db.insert(memberships).values(child.membership),
          ]),
        (error) => {
          lostKeyRace = isRosterNameKeyConflict(error);
          return lostKeyRace;
        },
      );
      return changed ?? projectParticipant(child.participant, child.person);
    },
  );

  if (!result.done) {
    if (result.kind === "unauthenticated") return c.json(unauthorized, 401);
    return lostKeyRace ? c.json(participantAlreadyRostered, 409) : c.json(teamNotFound, 404);
  }
  if (result.value === null) return c.json(teamNotFound, 404);
  if (result.value === "duplicate") return c.json(participantAlreadyRostered, 409);

  return c.json({ participant: result.value }, 201);
}

/**
 * The ACTIVE guardian edge on `participantId` whose guardian is, by the shared
 * person-identity rule, the same person as `input` — or undefined.
 *
 * Every attach call mints a fresh guardian Person (people carry no ownership
 * column, so an arbitrary `guardianPersonId` reference could not be authorized
 * owner-scoped), which is exactly why identity here is a NAME question and not
 * an id question. The duplicate_active_guardian invariant is this lookup coming
 * back defined; manual attach and roster import call it. Invitation acceptance
 * does not: an account-bound link may share a name with a placeholder.
 */
export async function findActiveGuardianByIdentity(
  tx: Db,
  participantId: string,
  input: { displayName: string; relationship: string },
) {
  return guardianNamedIn(
    tx,
    await activeGuardianLinks(tx, participantId, input.relationship),
    input.displayName,
  );
}

/** Every ACTIVE guardian link of one relationship on one child, account-bound ones included. */
function activeGuardianLinks(tx: Db, participantId: string, relationship: string) {
  return tx
    .select()
    .from(guardianRelationships)
    .where(
      and(
        eq(guardianRelationships.participantId, participantId),
        eq(guardianRelationships.relationship, relationship),
        eq(guardianRelationships.status, ACTIVE),
      ),
    )
    .all();
}

/** The link in `activeEdges` whose guardian has `displayName` by the shared rule, or undefined. */
async function guardianNamedIn(
  tx: Db,
  activeEdges: readonly InferRow<typeof guardianRelationships>[],
  displayName: string,
) {
  if (activeEdges.length === 0) return undefined;

  const guardians = await tx
    .select()
    .from(people)
    .where(
      inList(
        people.id,
        activeEdges.map((edge) => edge.guardianPersonId),
      ),
    )
    .all();
  const matched = new Set(
    guardians
      .filter((guardian) => sameDisplayName(guardian.displayName, displayName))
      .map((guardian) => guardian.id),
  );

  return activeEdges.find((edge) => matched.has(edge.guardianPersonId));
}

export async function hasDuplicateActiveGuardian(
  tx: Db,
  participantId: string,
  input: { displayName: string; relationship: string },
): Promise<boolean> {
  return (await findActiveGuardianByIdentity(tx, participantId, input)) !== undefined;
}

async function attachGuardian(
  c: Context<"/api/participants/:participantId/guardians">,
  db: Db,
  sessions: Sessions,
  clock: Clock,
) {
  const identity = await authenticatedAdult(db, sessions, c.header("cookie"));
  if (identity === undefined) return c.json(unauthorized, 401);

  const input = c.valid(attachGuardianInputSchema);
  const organizationId = await requestOrganizationId(db, c);
  let lostKeyRace = false;
  const result = await retryGuardedWrite(
    identity,
    () => authenticatedAdult(db, sessions, c.header("cookie")),
    async (actor) => {
      lostKeyRace = false;
      const participant = await db
        .select()
        .from(participants)
        .where(and(eq(participants.id, c.param("participantId")), eq(participants.status, ACTIVE)))
        .get();
      if (participant === undefined) return null;

      const membership = await db
        .select()
        .from(memberships)
        .where(
          and(
            eq(memberships.memberParticipantId, participant.id),
            eq(memberships.memberKind, "participant"),
            eq(memberships.status, ACTIVE),
          ),
        )
        .get();
      if (membership === undefined) return null;

      const access = await teamAccess(
        db,
        { teamId: membership.teamId, organizationId },
        actor.person.id,
      );
      if (access === undefined || !access.capabilities.manage) return null;

      const links = await activeGuardianLinks(db, participant.id, input.relationship);
      if ((await guardianNamedIn(db, links, input.displayName)) !== undefined) {
        return "duplicate" as const;
      }

      const guardian = await placeholderGuardianRows(
        participant.id,
        input,
        new Date(clock()).toISOString(),
      );
      const rosterProof: EvidenceProof = [
        rowUnchanged("participants", { id: participant.id, status: participant.status }),
        rowUnchanged("memberships", {
          id: membership.id,
          team_id: membership.teamId,
          member_kind: membership.memberKind,
          member_participant_id: membership.memberParticipantId,
          status: membership.status,
        }),
        activeGuardianLinksAre(participant.id, input.relationship, links.length + 1),
      ];
      const changed = await guardedOrChanged(
        () =>
          runGuardedBatch(db, proofGuard(access.proof, rosterProof), [
            db.insert(people).values(guardian.person),
            db.insert(guardianRelationships).values(guardian.edge),
          ]),
        (error) => {
          lostKeyRace = isRosterNameKeyConflict(error);
          return lostKeyRace;
        },
      );
      return changed ?? projectGuardian(guardian.edge, guardian.person);
    },
  );

  if (!result.done) {
    if (result.kind === "unauthenticated") return c.json(unauthorized, 401);
    return lostKeyRace ? c.json(guardianAlreadyAttached, 409) : c.json(participantNotFound, 404);
  }
  if (result.value === null) return c.json(participantNotFound, 404);
  if (result.value === "duplicate") return c.json(guardianAlreadyAttached, 409);

  return c.json({ guardian: result.value }, 201);
}

/**
 * The child has exactly `count` active links of `relationship`, as the attach
 * read them plus the one it writes: a link that lands between the read and the
 * batch, account-bound or not, fails the batch so the next read sees it.
 */
function activeGuardianLinksAre(participantId: string, relationship: string, count: number) {
  return {
    sql: "(SELECT COUNT(*) FROM guardian_relationships WHERE guardian_relationships.participant_id = ? AND guardian_relationships.relationship = ? AND guardian_relationships.status = ?) = ?",
    params: [participantId, relationship, ACTIVE, count],
  } satisfies SqlGuard;
}

export function registerRosterRoutes(
  app: Lesto,
  db: Db,
  sessions: Sessions,
  clock: Clock = Date.now,
) {
  return app
    .post("/api/teams/:teamId/seasons/:seasonId/participants", (c) =>
      addParticipant(c, db, sessions, clock),
    )
    .post("/api/participants/:participantId/guardians", (c) =>
      attachGuardian(c, db, sessions, clock),
    );
}
