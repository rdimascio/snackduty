import { and, eq, inList, ne, or } from "@lesto/db";
import type { Db, SqlDatabase } from "@lesto/db";
import type { Lesto } from "@lesto/web";
import { eraseAccountInputSchema, eraseParticipantInputSchema } from "@snackday/domain";

import type { Clock, SessionService } from "./application-contracts";
import { providerIdentityLinks, verifiedIdentityEmails } from "./authentication";
import { calendarFeedTokens } from "./calendar-feeds";
import { dutySlots } from "./duties";
import { emailSignInLinks } from "./email-sign-in";
import { eventAttendance } from "./events";
import {
  accounts,
  authenticatedAdult,
  clearedSessionCookie,
  people,
  revokeAllAccountSessions,
} from "./identity";
import { EMAIL_CANCELLED, EMAIL_PENDING } from "./email-status";
import { CLEARED_EMAIL_SCHEDULE, invitationSends } from "./invitation-sends";
import { invitations } from "./invitations";
import { isManagingGuardian, lessonAnswers } from "../../lessons/lessons";
import { sameDisplayName } from "./people-identity";
import { guardianRelationships, memberships, participants } from "./roster";
import { skillEvents } from "../../skills/skill-events";
import { adultMemberships, teams } from "./teams";

export const ERASED_ADULT_DISPLAY_NAME = "Former member";
const ENDED = "revoked";

const unauthorized = { error: "authentication required" } as const;
const participantNotFound = { error: "participant not found" } as const;
const confirmationMismatch = { error: "confirmation does not match" } as const;
const eraseNeedsInvitedGuardian = {
  error: "only a guardian invited by another adult can erase this child",
} as const;

const eraseSpansTeams = {
  error: "this child is on more than one team, so erasing needs support",
} as const;

export type ChildEraseAuthority = "allowed" | "not-found" | "self-granted" | "multi-team";

/** Every team that holds a roster row for the child, in any status. */
async function teamsHoldingChild(tx: Db, participantId: string): Promise<Set<string>> {
  const rows = await tx
    .select()
    .from(memberships)
    .where(eq(memberships.memberParticipantId, participantId))
    .all();
  return new Set(rows.map((row) => row.teamId));
}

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
  tx: Db,
  personId: string,
  participantId: string,
): Promise<ChildEraseAuthority> {
  if (!(await isManagingGuardian(tx, personId, participantId))) return "not-found";
  if ((await teamsHoldingChild(tx, participantId)).size > 1) return "multi-team";
  const accepted = await tx
    .select()
    .from(invitations)
    .where(
      and(
        eq(invitations.participantId, participantId),
        eq(invitations.acceptedByPersonId, personId),
        eq(invitations.status, "accepted"),
      ),
    )
    .all();
  const onlySelfGranted =
    accepted.length > 0 && accepted.every((row) => row.createdByPersonId === personId);
  return onlySelfGranted ? "self-granted" : "allowed";
}

/**
 * Hard-erases one child everywhere: every row that names, dates or describes
 * them, in foreign-key order, inside the caller's transaction.
 */
export async function eraseParticipant(tx: Db, participantId: string): Promise<void> {
  const participant = await tx
    .select()
    .from(participants)
    .where(eq(participants.id, participantId))
    .get();
  if (participant === undefined) return;

  await tx.delete(skillEvents).where(eq(skillEvents.participantId, participantId)).run();
  await tx.delete(lessonAnswers).where(eq(lessonAnswers.participantId, participantId)).run();
  await tx.delete(eventAttendance).where(eq(eventAttendance.participantId, participantId)).run();
  const childInvitations = await tx
    .select()
    .from(invitations)
    .where(eq(invitations.participantId, participantId))
    .all();
  const invitationIds = childInvitations.map((row) => row.id);
  if (invitationIds.length > 0) {
    await tx
      .delete(invitationSends)
      .where(inList(invitationSends.invitationId, invitationIds))
      .run();
    await tx.delete(invitations).where(inList(invitations.id, invitationIds)).run();
  }
  await tx.delete(memberships).where(eq(memberships.memberParticipantId, participantId)).run();
  const edges = await tx
    .select()
    .from(guardianRelationships)
    .where(eq(guardianRelationships.participantId, participantId))
    .all();
  await tx
    .delete(guardianRelationships)
    .where(eq(guardianRelationships.participantId, participantId))
    .run();
  await tx.delete(participants).where(eq(participants.id, participantId)).run();
  await tx.delete(people).where(eq(people.id, participant.personId)).run();
  for (const edge of edges) await deleteUnusedPlaceholderGuardian(tx, edge.guardianPersonId);
}

/**
 * A guardian typed in by a coach is a person with no account. Once the last
 * child they were linked to is erased, their name describes nobody we serve.
 */
async function deleteUnusedPlaceholderGuardian(tx: Db, personId: string): Promise<void> {
  const account = await tx.select().from(accounts).where(eq(accounts.personId, personId)).get();
  if (account !== undefined) return;
  const remainingEdge = await tx
    .select()
    .from(guardianRelationships)
    .where(eq(guardianRelationships.guardianPersonId, personId))
    .get();
  if (remainingEdge !== undefined) return;
  await tx.delete(people).where(eq(people.id, personId)).run();
}

/** A guardian who can still act for a child: an active person with an active account. */
async function isAccountHolder(tx: Db, personId: string): Promise<boolean> {
  const person = await tx.select().from(people).where(eq(people.id, personId)).get();
  if (person?.status !== "active") return false;
  const account = await tx.select().from(accounts).where(eq(accounts.personId, personId)).get();
  return account?.status === "active";
}

/** Active teams where this adult is the only owner left. */
async function soleOwnedTeams(tx: Db, personId: string) {
  const activeTeams = await tx.select().from(teams).where(eq(teams.status, "active")).all();
  const owned = [];
  for (const team of activeTeams) {
    const ownerMemberships = await tx
      .select()
      .from(adultMemberships)
      .where(
        and(
          eq(adultMemberships.teamId, team.id),
          eq(adultMemberships.role, "owner"),
          eq(adultMemberships.status, "active"),
        ),
      )
      .all();
    const owners = new Set(ownerMemberships.map((row) => row.personId));
    const creator = await tx
      .select()
      .from(people)
      .where(eq(people.id, team.createdByPersonId))
      .get();
    if (creator?.status === "active") owners.add(creator.id);
    if (owners.has(personId) && owners.size === 1) owned.push({ id: team.id, name: team.name });
  }
  return owned;
}

/**
 * Children with no other managing guardian who holds an active account. A
 * placeholder guardian typed in by a coach cannot sign in, so it does not count.
 */
async function soleGuardianOf(tx: Db, personId: string) {
  const edges = await tx
    .select()
    .from(guardianRelationships)
    .where(
      and(
        eq(guardianRelationships.guardianPersonId, personId),
        eq(guardianRelationships.status, "active"),
      ),
    )
    .all();
  const children = [];
  for (const edge of edges) {
    const others = await tx
      .select()
      .from(guardianRelationships)
      .where(
        and(
          eq(guardianRelationships.participantId, edge.participantId),
          eq(guardianRelationships.status, "active"),
          ne(guardianRelationships.guardianPersonId, personId),
        ),
      )
      .all();
    let othersManage = false;
    for (const row of others) {
      const manages = (JSON.parse(row.permissions) as string[]).includes("participant.manage");
      if (manages && (await isAccountHolder(tx, row.guardianPersonId))) othersManage = true;
    }
    if (!othersManage) children.push({ participantId: edge.participantId });
  }
  return children;
}

export type AccountEraseOutcome =
  | { readonly status: "erased" }
  | {
      readonly status: "blocked";
      readonly soleOwnerTeams: readonly { id: string; name: string }[];
      readonly soleGuardianOf: readonly { participantId: string }[];
    };

/**
 * Tombstones one adult. Teams, events and receipts keep NOT NULL references
 * to the person and account rows, so those rows stay, renamed and marked
 * deleted; every email, sign-in link, feed and membership is removed or ended.
 */
export async function eraseAccount(
  tx: Db,
  identity: { readonly accountId: string; readonly personId: string },
  nowIso: string,
): Promise<AccountEraseOutcome> {
  const soleOwnerTeams = await soleOwnedTeams(tx, identity.personId);
  const soleGuardian = await soleGuardianOf(tx, identity.personId);
  if (soleOwnerTeams.length > 0 || soleGuardian.length > 0) {
    return { status: "blocked", soleOwnerTeams, soleGuardianOf: soleGuardian };
  }

  const emails = await tx
    .select()
    .from(verifiedIdentityEmails)
    .where(eq(verifiedIdentityEmails.accountId, identity.accountId))
    .all();
  const addresses = emails.map((row) => row.normalizedEmail);
  const addressedToThisAdult = or(
    eq(invitations.recipientPersonId, identity.personId),
    eq(invitations.acceptedByPersonId, identity.personId),
    inList(invitations.recipientEmail, addresses),
  );
  const createdByOrAddressedToThisAdult = or(
    eq(invitations.createdByPersonId, identity.personId),
    addressedToThisAdult,
  );
  await tx
    .update(invitations)
    .set({ emailStatus: EMAIL_CANCELLED })
    .where(and(eq(invitations.emailStatus, EMAIL_PENDING), createdByOrAddressedToThisAdult))
    .run();
  await tx
    .update(invitations)
    .set(CLEARED_EMAIL_SCHEDULE)
    .where(createdByOrAddressedToThisAdult)
    .run();
  await tx
    .update(invitations)
    .set({ status: ENDED, updatedAt: nowIso })
    .where(
      and(
        eq(invitations.status, "pending"),
        or(eq(invitations.createdByPersonId, identity.personId), addressedToThisAdult),
      ),
    )
    .run();
  await tx
    .update(invitations)
    .set({ recipientEmail: null, inviteeLabel: ERASED_ADULT_DISPLAY_NAME, updatedAt: nowIso })
    .where(addressedToThisAdult)
    .run();
  await tx
    .delete(emailSignInLinks)
    .where(inList(emailSignInLinks.normalizedEmail, addresses))
    .run();
  await tx
    .delete(verifiedIdentityEmails)
    .where(eq(verifiedIdentityEmails.accountId, identity.accountId))
    .run();
  await tx
    .delete(providerIdentityLinks)
    .where(eq(providerIdentityLinks.accountId, identity.accountId))
    .run();
  await tx
    .delete(calendarFeedTokens)
    .where(eq(calendarFeedTokens.personId, identity.personId))
    .run();
  await tx
    .update(dutySlots)
    .set({ assigneePersonId: null, assignedByPersonId: null, assignedAt: null, updatedAt: nowIso })
    .where(eq(dutySlots.assigneePersonId, identity.personId))
    .run();
  await tx
    .update(adultMemberships)
    .set({ status: ENDED, updatedAt: nowIso })
    .where(eq(adultMemberships.personId, identity.personId))
    .run();
  await tx
    .update(memberships)
    .set({ status: ENDED, updatedAt: nowIso })
    .where(eq(memberships.memberPersonId, identity.personId))
    .run();
  await tx
    .update(guardianRelationships)
    .set({ status: ENDED, updatedAt: nowIso })
    .where(eq(guardianRelationships.guardianPersonId, identity.personId))
    .run();
  await tx
    .update(people)
    .set({ displayName: ERASED_ADULT_DISPLAY_NAME, status: "deleted", updatedAt: nowIso })
    .where(eq(people.id, identity.personId))
    .run();
  await tx
    .update(accounts)
    .set({ status: "deleted", updatedAt: nowIso })
    .where(eq(accounts.id, identity.accountId))
    .run();
  return { status: "erased" };
}

export interface ErasureRouteOptions {
  readonly db: Db;
  readonly sql: SqlDatabase;
  readonly sessions: SessionService;
  readonly clock: Clock;
}

export function registerErasureRoutes(app: Lesto, options: ErasureRouteOptions) {
  return app
    .post("/api/participants/:participantId/erase", async (c) => {
      const identity = await authenticatedAdult(options.db, options.sessions, c.header("cookie"));
      if (identity === undefined) return c.json(unauthorized, 401);
      const input = c.valid(eraseParticipantInputSchema);
      const participantId = c.param("participantId");
      const outcome = await options.db.transaction(async (tx) => {
        const authority = await childEraseAuthority(tx, identity.person.id, participantId);
        if (authority !== "allowed") return authority;
        const participant = await tx
          .select()
          .from(participants)
          .where(eq(participants.id, participantId))
          .get();
        const child =
          participant === undefined
            ? undefined
            : await tx.select().from(people).where(eq(people.id, participant.personId)).get();
        if (child === undefined) return "not-found" as const;
        if (!sameDisplayName(child.displayName, input.confirmName)) return "mismatch" as const;
        await eraseParticipant(tx, participantId);
        return "erased" as const;
      });
      if (outcome === "not-found") return c.json(participantNotFound, 404);
      if (outcome === "self-granted") return c.json(eraseNeedsInvitedGuardian, 403);
      if (outcome === "multi-team") return c.json(eraseSpansTeams, 409);
      if (outcome === "mismatch") return c.json(confirmationMismatch, 422);
      return c.json({ erased: true });
    })
    .post("/api/account/erase", async (c) => {
      const identity = await authenticatedAdult(options.db, options.sessions, c.header("cookie"));
      if (identity === undefined) return c.json(unauthorized, 401);
      c.valid(eraseAccountInputSchema);
      const nowIso = new Date(options.clock()).toISOString();
      const outcome = await options.db.transaction((tx) =>
        eraseAccount(tx, { accountId: identity.account.id, personId: identity.person.id }, nowIso),
      );
      if (outcome.status === "blocked") {
        return c.json(
          {
            error: "account erase blocked",
            soleOwnerTeams: outcome.soleOwnerTeams,
            soleGuardianOf: outcome.soleGuardianOf,
          },
          409,
        );
      }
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
