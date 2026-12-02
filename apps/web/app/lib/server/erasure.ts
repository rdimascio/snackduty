import { and, eq, inList, ne, or, rawChanges } from "@lesto/db";
import type { BatchQuery, Condition, Db, InferRow, SqlDatabase } from "@lesto/db";
import type { Lesto } from "@lesto/web";
import { eraseAccountInputSchema, eraseParticipantInputSchema } from "@snackday/domain";

import type { Clock, SessionService } from "./application-contracts";
import { providerIdentityLinks, verifiedIdentityEmails } from "./authentication";
import { abortUnless, proofGuard, rowUnchanged, runGuardedBatch } from "./authorization";
import type { SqlGuard } from "./authorization";
import { calendarFeedTokens } from "./calendar-feeds";
import { dutySlots } from "./duties";
import { emailSignInLinks } from "./email-sign-in";
import { errorChain } from "./error-chain";
import { eventAttendance } from "./events";
import { EVIDENCE_CHANGED, guardedOrChanged, retryGuardedWrite } from "./guarded-retry";
import {
  accounts,
  authenticatedAdult,
  clearedSessionCookie,
  people,
  revokeAllAccountSessions,
} from "./identity";
import type { AdultIdentity } from "./identity";
import { EMAIL_CANCELLED, EMAIL_PENDING } from "./email-status";
import { invitations } from "./invitations";
import { lessonAnswers } from "../../lessons/lessons";
import { sameDisplayName } from "./people-identity";
import { guardianRelationships, memberships, participants } from "./roster";
import { D1_MAX_BOUND_PARAMETERS, skillEvents } from "../../skills/skill-events";
import { adultMemberships, teams } from "./teams";
import { isForeignKeyViolation } from "./unique-violation";

export const ERASED_ADULT_DISPLAY_NAME = "Former member";
const ENDED = "revoked";
const ACTIVE = "active";
const DELETED = "deleted";
const PENDING = "pending";
const ACCEPTED = "accepted";
const OWNER = "owner";
const PARTICIPANT_MANAGE = "participant.manage";

const unauthorized = { error: "authentication required" } as const;
const participantNotFound = { error: "participant not found" } as const;
const confirmationMismatch = { error: "confirmation does not match" } as const;
const eraseNeedsInvitedGuardian = {
  error: "only a guardian invited by another adult can erase this child",
} as const;

const eraseSpansTeams = {
  error: "this child is on more than one team, so erasing needs support",
} as const;

const accountEraseBlocked = "account erase blocked";
export const ACCOUNT_ERASE_INTERRUPTED = "account changed during erase; try again";

export type ChildEraseAuthority = "allowed" | "not-found" | "self-granted" | "multi-team";

/** Room left in each statement for the filters beside one IN list, under D1's bound parameter limit. */
const PARAMETERS_BESIDE_AN_IN_LIST = 20;
const IDS_PER_STATEMENT = D1_MAX_BOUND_PARAMETERS - PARAMETERS_BESIDE_AN_IN_LIST;

function chunked<T>(items: readonly T[]): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < items.length; start += IDS_PER_STATEMENT) {
    chunks.push(items.slice(start, start + IDS_PER_STATEMENT));
  }
  return chunks;
}

/** The chunks of `ids`, or one empty chunk, so a statement that ORs other filters with the IN list still runs. */
function chunkedOrOneEmpty<T>(items: readonly T[]): T[][] {
  return items.length === 0 ? [[]] : chunked(items);
}

async function readInChunks<T>(
  ids: readonly string[],
  read: (chunk: string[]) => Promise<T[]>,
): Promise<T[]> {
  const rows: T[] = [];
  for (const chunk of chunked(ids)) rows.push(...(await read(chunk)));
  return rows;
}

function distinct(values: Iterable<string>): string[] {
  return [...new Set(values)];
}

function grantsManage(permissions: string): boolean {
  return (JSON.parse(permissions) as string[]).includes(PARTICIPANT_MANAGE);
}

/** Holds while exactly `expected` rows of `table` match `where`. */
function rowCountIs(
  table: string,
  where: string,
  params: readonly unknown[],
  expected: number,
): SqlGuard {
  return {
    sql: `(SELECT COUNT(*) FROM ${table} WHERE ${where}) = ?`,
    params: [...params, expected],
  };
}

/** `abortUnless` statements that hold every clause once, each statement under D1's bound parameter limit. */
function guardStatements(clauses: readonly SqlGuard[]): BatchQuery<{ changes: number }>[] {
  const unique = new Map<string, SqlGuard>();
  for (const clause of clauses) {
    unique.set(`${clause.sql}\u0000${JSON.stringify(clause.params)}`, clause);
  }
  const groups: SqlGuard[][] = [];
  let group: SqlGuard[] = [];
  let groupParameters = 0;
  for (const clause of unique.values()) {
    if (group.length > 0 && groupParameters + clause.params.length > D1_MAX_BOUND_PARAMETERS) {
      groups.push(group);
      group = [];
      groupParameters = 0;
    }
    group.push(clause);
    groupParameters += clause.params.length;
  }
  if (group.length > 0) groups.push(group);
  return groups.map((clausesInStatement) => abortUnless(proofGuard(clausesInStatement)));
}

/**
 * An UPDATE that changes nothing, so on Postgres a racing write to these rows
 * waits for this batch and the next statement reads its committed result.
 */
function lockRows(
  table: "adult_memberships" | "guardian_relationships",
  ids: readonly string[],
): BatchQuery<{ changes: number }>[] {
  return chunked(ids).map((chunk) =>
    rawChanges(
      `UPDATE ${table} SET status = status WHERE id IN (${chunk.map(() => "?").join(", ")})`,
      chunk,
    ),
  );
}

const POSTGRES_DEADLOCK_DETECTED = "40P01";

const CHILD_ERASE_TABLES = [
  "skill_events",
  "lesson_answers",
  "event_attendance",
  "invitation_sends",
  "invitations",
  "memberships",
  "guardian_relationships",
  "participants",
  "people",
];

const ACCOUNT_ERASE_TABLES = [
  "invitations",
  "email_sign_in_links",
  "verified_identity_emails",
  "provider_identity_links",
  "calendar_feed_tokens",
  "duty_slots",
  "adult_memberships",
  "memberships",
  "guardian_relationships",
  "people",
  "accounts",
];

function isDeadlock(error: unknown): boolean {
  return errorChain(error).some(
    (link) => (link as { code?: unknown } | null)?.code === POSTGRES_DEADLOCK_DETECTED,
  );
}

/**
 * A write that landed between the reads and the batch, which a fresh read
 * resolves; the batch wrote nothing. A foreign key failure counts only on the
 * first try: one that repeats on fresh reads is not a race, so it surfaces.
 */
function racedErasure(tables: readonly string[], firstTry: boolean) {
  return (error: unknown): boolean =>
    (firstTry && isForeignKeyViolation(error, tables)) || isDeadlock(error);
}

const FIRST_TRY = 1;

/** Calls `attempt` with whether this is the request's first try. */
function numberedTries<T>(attempt: (actor: AdultIdentity, firstTry: boolean) => Promise<T>) {
  let tries = 0;
  return (actor: AdultIdentity): Promise<T> => {
    tries += 1;
    return attempt(actor, tries === FIRST_TRY);
  };
}

/** The actor's active account and person, pinned; undefined once either is gone. */
async function actorProof(db: Db, identity: AdultIdentity): Promise<SqlGuard[] | undefined> {
  const account = await db
    .select()
    .from(accounts)
    .where(
      and(
        eq(accounts.id, identity.account.id),
        eq(accounts.personId, identity.person.id),
        eq(accounts.status, ACTIVE),
      ),
    )
    .get();
  const person = await db
    .select()
    .from(people)
    .where(and(eq(people.id, identity.person.id), eq(people.status, ACTIVE)))
    .get();
  if (account === undefined || person === undefined) return undefined;
  return [
    rowUnchanged("accounts", { id: account.id, person_id: account.personId, status: ACTIVE }),
    rowUnchanged("people", { id: person.id, status: ACTIVE }),
  ];
}

type GuardianEdgeRow = InferRow<typeof guardianRelationships>;

function pinnedEdge(edge: GuardianEdgeRow): SqlGuard {
  return rowUnchanged("guardian_relationships", {
    id: edge.id,
    guardian_person_id: edge.guardianPersonId,
    participant_id: edge.participantId,
    status: edge.status,
    permissions: edge.permissions,
  });
}

export interface ChildEraseEvidence {
  readonly authority: ChildEraseAuthority;
  /** Holds while every row behind an `allowed` answer is unchanged; empty otherwise. */
  readonly proof: readonly SqlGuard[];
}

const refused = (authority: Exclude<ChildEraseAuthority, "allowed">): ChildEraseEvidence => ({
  authority,
  proof: [],
});

/**
 * THE rule for who may hard-erase a child, kept in one place so a stricter
 * flow (blocking self-acceptance, or notify-and-wait) can replace it later.
 *
 * Coaches send every guardian invitation, so no invitation history can tell
 * a real parent from a coach's second email account. Until a notify-and-wait
 * flow lets other guardians and team owners object, an erase may only reach
 * one team: a child on several teams needs support.
 *
 * A link the guardian invited themselves to (an owner inviting their own
 * address) still cannot erase, even on one team.
 */
export async function childEraseAuthority(
  db: Db,
  personId: string,
  participantId: string,
): Promise<ChildEraseEvidence> {
  const edges = await db
    .select()
    .from(guardianRelationships)
    .where(
      and(
        eq(guardianRelationships.guardianPersonId, personId),
        eq(guardianRelationships.participantId, participantId),
        eq(guardianRelationships.status, ACTIVE),
      ),
    )
    .all();
  const managing = edges.filter((edge) => grantsManage(edge.permissions));
  if (managing.length === 0) return refused("not-found");

  const holdings = await db
    .select()
    .from(memberships)
    .where(eq(memberships.memberParticipantId, participantId))
    .all();
  if (new Set(holdings.map((row) => row.teamId)).size > 1) return refused("multi-team");

  const accepted = await db
    .select()
    .from(invitations)
    .where(
      and(
        eq(invitations.participantId, participantId),
        eq(invitations.acceptedByPersonId, personId),
        eq(invitations.status, ACCEPTED),
      ),
    )
    .all();
  const onlySelfGranted =
    accepted.length > 0 && accepted.every((row) => row.createdByPersonId === personId);
  if (onlySelfGranted) return refused("self-granted");

  return {
    authority: "allowed",
    proof: [
      ...managing.map((edge) => pinnedEdge(edge)),
      rowCountIs(
        "memberships",
        "memberships.member_participant_id = ?",
        [participantId],
        holdings.length,
      ),
      ...holdings.map((row) =>
        rowUnchanged("memberships", {
          id: row.id,
          team_id: row.teamId,
          member_participant_id: participantId,
        }),
      ),
      rowCountIs(
        "invitations",
        "invitations.participant_id = ? AND invitations.accepted_by_person_id = ? AND invitations.status = ?",
        [participantId, personId, ACCEPTED],
        accepted.length,
      ),
      ...accepted.map((row) =>
        rowUnchanged("invitations", {
          id: row.id,
          participant_id: participantId,
          accepted_by_person_id: personId,
          status: ACCEPTED,
          created_by_person_id: row.createdByPersonId,
        }),
      ),
    ],
  };
}

/**
 * A guardian typed in by a coach is a person with no account. Once the last
 * child they were linked to is erased, their name describes nobody we serve.
 * The batch checks both conditions when it runs, after the child's links are gone.
 */
function deleteUnusedPlaceholderGuardian(personId: string): BatchQuery<{ changes: number }> {
  return rawChanges(
    "DELETE FROM people WHERE people.id = ? AND NOT EXISTS (SELECT 1 FROM accounts WHERE accounts.person_id = ?) AND NOT EXISTS (SELECT 1 FROM guardian_relationships WHERE guardian_relationships.guardian_person_id = ?)",
    [personId, personId, personId],
  );
}

/**
 * Hard-erases one child everywhere: every row that names, dates or describes
 * them, in foreign-key order. Every statement matches by the child, so a row
 * written for them after the reads is erased too.
 */
function participantErasure(
  db: Db,
  participant: InferRow<typeof participants>,
  guardianPersonIds: readonly string[],
): BatchQuery<unknown>[] {
  return [
    db.delete(skillEvents).where(eq(skillEvents.participantId, participant.id)),
    db.delete(lessonAnswers).where(eq(lessonAnswers.participantId, participant.id)),
    db.delete(eventAttendance).where(eq(eventAttendance.participantId, participant.id)),
    rawChanges(
      "DELETE FROM invitation_sends WHERE invitation_id IN (SELECT invitations.id FROM invitations WHERE invitations.participant_id = ?)",
      [participant.id],
    ),
    db.delete(invitations).where(eq(invitations.participantId, participant.id)),
    db.delete(memberships).where(eq(memberships.memberParticipantId, participant.id)),
    db.delete(guardianRelationships).where(eq(guardianRelationships.participantId, participant.id)),
    db.delete(participants).where(eq(participants.id, participant.id)),
    db.delete(people).where(eq(people.id, participant.personId)),
    ...guardianPersonIds.map((personId) => deleteUnusedPlaceholderGuardian(personId)),
  ];
}

type ChildEraseOutcome = Exclude<ChildEraseAuthority, "allowed"> | "mismatch" | "erased";

async function eraseChildOnce(
  db: Db,
  identity: AdultIdentity,
  participantId: string,
  confirmName: string,
  firstTry: boolean,
): Promise<ChildEraseOutcome | typeof EVIDENCE_CHANGED> {
  const actor = await actorProof(db, identity);
  if (actor === undefined) return EVIDENCE_CHANGED;
  const { authority, proof } = await childEraseAuthority(db, identity.person.id, participantId);
  if (authority !== "allowed") return authority;
  const participant = await db
    .select()
    .from(participants)
    .where(eq(participants.id, participantId))
    .get();
  const child =
    participant === undefined
      ? undefined
      : await db.select().from(people).where(eq(people.id, participant.personId)).get();
  if (participant === undefined || child === undefined) return "not-found";
  if (!sameDisplayName(child.displayName, confirmName)) return "mismatch";

  const childEdges = await db
    .select()
    .from(guardianRelationships)
    .where(eq(guardianRelationships.participantId, participantId))
    .all();
  const childRows: SqlGuard[] = [
    rowUnchanged("participants", { id: participant.id, person_id: participant.personId }),
    rowUnchanged("people", { id: child.id, display_name: child.displayName }),
    rowCountIs(
      "guardian_relationships",
      "guardian_relationships.participant_id = ?",
      [participantId],
      childEdges.length,
    ),
    ...childEdges.map((edge) =>
      rowUnchanged("guardian_relationships", {
        id: edge.id,
        guardian_person_id: edge.guardianPersonId,
        participant_id: participantId,
      }),
    ),
  ];
  const guardianPersonIds = distinct(childEdges.map((edge) => edge.guardianPersonId));

  const changed = await guardedOrChanged(
    () =>
      runGuardedBatch(db, proofGuard(actor), [
        ...guardStatements([...proof, ...childRows]),
        ...participantErasure(db, participant, guardianPersonIds),
      ]),
    racedErasure(CHILD_ERASE_TABLES, firstTry),
  );
  return changed ?? "erased";
}

interface ReadDecision<T> {
  readonly found: readonly T[];
  /** Holds while the rows behind `found` are unchanged and no row that could change it appeared. */
  readonly proof: readonly SqlGuard[];
  /** Rows a racing erase of another adult writes, locked first so the two batches run one after the other. */
  readonly lockedIds: readonly string[];
}

type AdultMembershipRow = InferRow<typeof adultMemberships>;

function pinnedOwnership(row: AdultMembershipRow): SqlGuard {
  return rowUnchanged("adult_memberships", {
    id: row.id,
    team_id: row.teamId,
    person_id: row.personId,
    role: row.role,
    status: row.status,
  });
}

/**
 * Active teams where this adult is the only owner left. Only a team the adult
 * owns or created can be one, so the reads start there, across organizations.
 */
async function soleOwnedTeams(
  db: Db,
  personId: string,
): Promise<ReadDecision<{ id: string; name: string }>> {
  const ownMemberships = await db
    .select()
    .from(adultMemberships)
    .where(
      and(
        eq(adultMemberships.personId, personId),
        eq(adultMemberships.role, OWNER),
        eq(adultMemberships.status, ACTIVE),
      ),
    )
    .all();
  const teamsRead = new Map<string, InferRow<typeof teams>>();
  for (const chunk of chunkedOrOneEmpty(distinct(ownMemberships.map((row) => row.teamId)))) {
    const rows = await db
      .select()
      .from(teams)
      .where(or(eq(teams.createdByPersonId, personId), inList(teams.id, chunk)))
      .all();
    for (const row of rows) teamsRead.set(row.id, row);
  }
  const activeTeams = [...teamsRead.values()].filter((team) => team.status === ACTIVE);
  const ownerRows = await readInChunks(
    activeTeams.map((team) => team.id),
    (chunk) =>
      db
        .select()
        .from(adultMemberships)
        .where(
          and(
            inList(adultMemberships.teamId, chunk),
            eq(adultMemberships.role, OWNER),
            eq(adultMemberships.status, ACTIVE),
          ),
        )
        .all(),
  );
  const creators = await readInChunks(
    distinct(activeTeams.map((team) => team.createdByPersonId)),
    (chunk) => db.select().from(people).where(inList(people.id, chunk)).all(),
  );
  const activeCreators = new Set(
    creators.filter((creator) => creator.status === ACTIVE).map((creator) => creator.id),
  );

  const found = [];
  for (const team of activeTeams) {
    const owners = new Set(
      ownerRows.filter((row) => row.teamId === team.id).map((row) => row.personId),
    );
    if (activeCreators.has(team.createdByPersonId)) owners.add(team.createdByPersonId);
    if (owners.has(personId) && owners.size === 1) found.push({ id: team.id, name: team.name });
  }

  const ownerships = [...ownMemberships, ...ownerRows];
  return {
    found,
    proof: [
      rowCountIs(
        "adult_memberships",
        "adult_memberships.person_id = ? AND adult_memberships.role = ? AND adult_memberships.status = ?",
        [personId, OWNER, ACTIVE],
        ownMemberships.length,
      ),
      rowCountIs(
        "teams",
        "teams.created_by_person_id = ?",
        [personId],
        [...teamsRead.values()].filter((team) => team.createdByPersonId === personId).length,
      ),
      ...[...teamsRead.values()].map((team) =>
        rowUnchanged("teams", {
          id: team.id,
          status: team.status,
          created_by_person_id: team.createdByPersonId,
        }),
      ),
      ...ownerships.map((row) => pinnedOwnership(row)),
      ...creators.map((creator) =>
        rowUnchanged("people", { id: creator.id, status: creator.status }),
      ),
    ],
    lockedIds: distinct(ownerships.map((row) => row.id)),
  };
}

/**
 * Children with no other managing guardian who holds an active account. A
 * placeholder guardian typed in by a coach cannot sign in, so it does not count.
 */
async function soleGuardianOf(
  db: Db,
  personId: string,
): Promise<ReadDecision<{ participantId: string }>> {
  const edges = await db
    .select()
    .from(guardianRelationships)
    .where(
      and(
        eq(guardianRelationships.guardianPersonId, personId),
        eq(guardianRelationships.status, ACTIVE),
      ),
    )
    .all();
  const otherManagers = (
    await readInChunks(distinct(edges.map((edge) => edge.participantId)), (chunk) =>
      db
        .select()
        .from(guardianRelationships)
        .where(
          and(
            inList(guardianRelationships.participantId, chunk),
            eq(guardianRelationships.status, ACTIVE),
            ne(guardianRelationships.guardianPersonId, personId),
          ),
        )
        .all(),
    )
  ).filter((edge) => grantsManage(edge.permissions));
  const managerIds = distinct(otherManagers.map((edge) => edge.guardianPersonId));
  const activePeople = await readInChunks(managerIds, (chunk) =>
    db
      .select()
      .from(people)
      .where(and(inList(people.id, chunk), eq(people.status, ACTIVE)))
      .all(),
  );
  const activeAccounts = await readInChunks(managerIds, (chunk) =>
    db
      .select()
      .from(accounts)
      .where(and(inList(accounts.personId, chunk), eq(accounts.status, ACTIVE)))
      .all(),
  );
  const accountHolders = new Set(
    activeAccounts
      .map((account) => account.personId)
      .filter((id) => activePeople.some((person) => person.id === id)),
  );
  const countedManagers = otherManagers.filter((edge) => accountHolders.has(edge.guardianPersonId));

  const found = edges
    .filter((edge) => !countedManagers.some((other) => other.participantId === edge.participantId))
    .map((edge) => ({ participantId: edge.participantId }));
  return {
    found,
    proof: [
      rowCountIs(
        "guardian_relationships",
        "guardian_relationships.guardian_person_id = ? AND guardian_relationships.status = ?",
        [personId, ACTIVE],
        edges.length,
      ),
      ...[...edges, ...countedManagers].map((edge) => pinnedEdge(edge)),
      ...activePeople
        .filter((person) => accountHolders.has(person.id))
        .map((person) => rowUnchanged("people", { id: person.id, status: ACTIVE })),
      ...activeAccounts
        .filter((account) => accountHolders.has(account.personId))
        .map((account) =>
          rowUnchanged("accounts", {
            id: account.id,
            person_id: account.personId,
            status: ACTIVE,
          }),
        ),
    ],
    lockedIds: distinct([...edges, ...countedManagers].map((edge) => edge.id)),
  };
}

export type AccountEraseOutcome =
  | { readonly status: "erased" }
  | {
      readonly status: "blocked";
      readonly soleOwnerTeams: readonly { id: string; name: string }[];
      readonly soleGuardianOf: readonly { participantId: string }[];
    };

/** Invitations sent to this adult by person or by one of `addresses`. */
function addressedTo(personId: string, addresses: readonly string[]): Condition {
  return or(
    eq(invitations.recipientPersonId, personId),
    eq(invitations.acceptedByPersonId, personId),
    inList(invitations.recipientEmail, [...addresses]),
  );
}

function addressedToSql(personId: string, addresses: readonly string[]): SqlGuard {
  const byEmail =
    addresses.length === 0
      ? "1 = 0"
      : `invitations.recipient_email IN (${addresses.map(() => "?").join(", ")})`;
  return {
    sql: `invitations.recipient_person_id = ? OR invitations.accepted_by_person_id = ? OR ${byEmail}`,
    params: [personId, personId, ...addresses],
  };
}

/**
 * Tombstones one adult. Teams, events and receipts keep NOT NULL references
 * to the person and account rows, so those rows stay, renamed and marked
 * deleted; every email, sign-in link, feed and membership is removed or ended.
 */
function accountErasure(
  db: Db,
  identity: AdultIdentity,
  addresses: readonly string[],
  nowIso: string,
): BatchQuery<unknown>[] {
  const personId = identity.person.id;
  const addressChunks = chunkedOrOneEmpty(addresses);
  return [
    ...addressChunks.map((chunk) => {
      const addressed = addressedToSql(personId, chunk);
      return rawChanges(
        `UPDATE invitations SET email_status = CASE WHEN email_status = ? THEN ? ELSE email_status END, email_payload = NULL, email_next_attempt_at = NULL WHERE invitations.created_by_person_id = ? OR ${addressed.sql}`,
        [EMAIL_PENDING, EMAIL_CANCELLED, personId, ...addressed.params],
      );
    }),
    ...addressChunks.map((chunk) =>
      db
        .update(invitations)
        .set({ status: ENDED, updatedAt: nowIso })
        .where(
          and(
            eq(invitations.status, PENDING),
            or(eq(invitations.createdByPersonId, personId), addressedTo(personId, chunk)),
          ),
        ),
    ),
    ...addressChunks.map((chunk) =>
      db
        .update(invitations)
        .set({ recipientEmail: null, inviteeLabel: ERASED_ADULT_DISPLAY_NAME, updatedAt: nowIso })
        .where(addressedTo(personId, chunk)),
    ),
    ...chunked(addresses).map((chunk) =>
      db.delete(emailSignInLinks).where(inList(emailSignInLinks.normalizedEmail, chunk)),
    ),
    db
      .delete(verifiedIdentityEmails)
      .where(eq(verifiedIdentityEmails.accountId, identity.account.id)),
    db
      .delete(providerIdentityLinks)
      .where(eq(providerIdentityLinks.accountId, identity.account.id)),
    db.delete(calendarFeedTokens).where(eq(calendarFeedTokens.personId, personId)),
    db
      .update(dutySlots)
      .set({
        assigneePersonId: null,
        assignedByPersonId: null,
        assignedAt: null,
        updatedAt: nowIso,
      })
      .where(eq(dutySlots.assigneePersonId, personId)),
    db
      .update(adultMemberships)
      .set({ status: ENDED, updatedAt: nowIso })
      .where(eq(adultMemberships.personId, personId)),
    db
      .update(memberships)
      .set({ status: ENDED, updatedAt: nowIso })
      .where(eq(memberships.memberPersonId, personId)),
    db
      .update(guardianRelationships)
      .set({ status: ENDED, updatedAt: nowIso })
      .where(eq(guardianRelationships.guardianPersonId, personId)),
    db
      .update(people)
      .set({ displayName: ERASED_ADULT_DISPLAY_NAME, status: DELETED, updatedAt: nowIso })
      .where(eq(people.id, personId)),
    db
      .update(accounts)
      .set({ status: DELETED, updatedAt: nowIso })
      .where(eq(accounts.id, identity.account.id)),
  ];
}

/** Holds once the batch has tombstoned the adult's account and person. */
function tombstoned(identity: AdultIdentity): SqlGuard[] {
  return [
    rowUnchanged("accounts", {
      id: identity.account.id,
      person_id: identity.person.id,
      status: DELETED,
    }),
    rowUnchanged("people", {
      id: identity.person.id,
      display_name: ERASED_ADULT_DISPLAY_NAME,
      status: DELETED,
    }),
  ];
}

interface AccountEraseTry {
  readonly nowIso: string;
  readonly firstTry: boolean;
  /** Only Postgres runs other statements between a batch's statements, so only it needs row locks. */
  readonly lockRead: boolean;
}

async function eraseAccountOnce(
  db: Db,
  identity: AdultIdentity,
  { nowIso, firstTry, lockRead }: AccountEraseTry,
): Promise<AccountEraseOutcome | typeof EVIDENCE_CHANGED> {
  const actor = await actorProof(db, identity);
  if (actor === undefined) return EVIDENCE_CHANGED;
  const owned = await soleOwnedTeams(db, identity.person.id);
  const guarded = await soleGuardianOf(db, identity.person.id);
  if (owned.found.length > 0 || guarded.found.length > 0) {
    return { status: "blocked", soleOwnerTeams: owned.found, soleGuardianOf: guarded.found };
  }

  const emails = await db
    .select()
    .from(verifiedIdentityEmails)
    .where(eq(verifiedIdentityEmails.accountId, identity.account.id))
    .all();
  const emailRows: SqlGuard[] = [
    rowCountIs(
      "verified_identity_emails",
      "verified_identity_emails.account_id = ?",
      [identity.account.id],
      emails.length,
    ),
    ...emails.map((row) =>
      rowUnchanged("verified_identity_emails", {
        id: row.id,
        account_id: identity.account.id,
        normalized_email: row.normalizedEmail,
      }),
    ),
  ];
  const addresses = distinct(emails.map((row) => row.normalizedEmail));
  const rowLocks = lockRead
    ? [
        ...lockRows("adult_memberships", owned.lockedIds),
        ...lockRows("guardian_relationships", guarded.lockedIds),
      ]
    : [];

  const changed = await guardedOrChanged(
    () =>
      runGuardedBatch(db, proofGuard(tombstoned(identity)), [
        ...rowLocks,
        ...guardStatements([...actor, ...owned.proof, ...guarded.proof, ...emailRows]),
        ...accountErasure(db, identity, addresses, nowIso),
      ]),
    racedErasure(ACCOUNT_ERASE_TABLES, firstTry),
  );
  return changed ?? { status: "erased" };
}

function blockedBody(error: string, outcome: Extract<AccountEraseOutcome, { status: "blocked" }>) {
  return {
    error,
    soleOwnerTeams: outcome.soleOwnerTeams,
    soleGuardianOf: outcome.soleGuardianOf,
  };
}

const nothingBlocking = { status: "blocked", soleOwnerTeams: [], soleGuardianOf: [] } as const;

export interface ErasureRouteOptions {
  readonly db: Db;
  readonly sql: SqlDatabase;
  readonly sessions: SessionService;
  readonly clock: Clock;
}

export function registerErasureRoutes(app: Lesto, options: ErasureRouteOptions) {
  const { db, sessions } = options;
  return app
    .post("/api/participants/:participantId/erase", async (c) => {
      const identity = await authenticatedAdult(db, sessions, c.header("cookie"));
      if (identity === undefined) return c.json(unauthorized, 401);
      const input = c.valid(eraseParticipantInputSchema);
      const participantId = c.param("participantId");
      const result = await retryGuardedWrite(
        identity,
        () => authenticatedAdult(db, sessions, c.header("cookie")),
        numberedTries((actor, firstTry) =>
          eraseChildOnce(db, actor, participantId, input.confirmName, firstTry),
        ),
      );
      if (!result.done) {
        return result.kind === "unauthenticated"
          ? c.json(unauthorized, 401)
          : c.json(participantNotFound, 404);
      }
      const outcome = result.value;
      if (outcome === "not-found") return c.json(participantNotFound, 404);
      if (outcome === "self-granted") return c.json(eraseNeedsInvitedGuardian, 403);
      if (outcome === "multi-team") return c.json(eraseSpansTeams, 409);
      if (outcome === "mismatch") return c.json(confirmationMismatch, 422);
      return c.json({ erased: true });
    })
    .post("/api/account/erase", async (c) => {
      const identity = await authenticatedAdult(db, sessions, c.header("cookie"));
      if (identity === undefined) return c.json(unauthorized, 401);
      c.valid(eraseAccountInputSchema);
      const nowIso = new Date(options.clock()).toISOString();
      const result = await retryGuardedWrite(
        identity,
        () => authenticatedAdult(db, sessions, c.header("cookie")),
        numberedTries((actor, firstTry) =>
          eraseAccountOnce(db, actor, {
            nowIso,
            firstTry,
            lockRead: options.sql.dialect === "postgres",
          }),
        ),
      );
      if (!result.done) {
        return result.kind === "unauthenticated"
          ? c.json(unauthorized, 401)
          : c.json(blockedBody(ACCOUNT_ERASE_INTERRUPTED, nothingBlocking), 409);
      }
      const outcome = result.value;
      if (outcome.status === "blocked")
        return c.json(blockedBody(accountEraseBlocked, outcome), 409);
      await revokeAllAccountSessions(options.sql, identity.account.id);
      return {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Set-Cookie": clearedSessionCookie(options.sessions.mode === "verified"),
        },
        body: JSON.stringify({ erased: true }),
      };
    });
}
