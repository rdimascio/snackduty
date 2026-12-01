import {
  and,
  createDb,
  createTableSql,
  defineTable,
  dropTableSql,
  eq,
  gt,
  lt,
  lte,
  text,
} from "@lesto/db";
import type { BatchQuery, Db, Dialect, InferRow, SqlDatabase } from "@lesto/db";
import type { MigrationEntry } from "@lesto/migrate";
import { recipientBindingSchema } from "@snackday/domain";
import { z } from "zod";

import { hashBearerToken } from "./bearer-tokens";
import {
  EMAIL_CANCELLED,
  EMAIL_FAILED,
  EMAIL_PENDING,
  EMAIL_RETRY_BATCH_SIZE,
  EMAIL_SENT,
  emailErrorCode,
  emailRetryReport,
  hasEmailAttemptLeft,
  INLINE_SEND_TIMEOUT_MS,
  isLastEmailAttempt,
  MAX_EMAIL_ATTEMPTS,
  nextEmailAttemptAt,
  sendAfterCommit,
} from "./email-status";
import type { EmailAttemptOutcome, EmailRetryReport, SendOptions } from "./email-status";
import type { InviteDeliverer, InviteDelivery } from "./invite-delivery";
import { invitations } from "./invitations";
import { accounts, people } from "./identity";
import { ownedActiveTeam, teams } from "./teams";
import type { TeamScope } from "./teams";

const outboxColumnsV012 = {
  id: text("id").primaryKey(),
  invitationId: text("invitation_id")
    .notNull()
    .references(() => invitations.id),
  deliveryKey: text("delivery_key").notNull().unique(),
  tokenHash: text("token_hash").notNull(),
  encryptedPayload: text("encrypted_payload").notNull(),
  status: text("status").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
  queuedAt: text("queued_at"),
  deliveredAt: text("delivered_at"),
};
const invitationOutboxV012 = defineTable("invitation_delivery_outbox", outboxColumnsV012);
const invitationOutboxV018 = defineTable("invitation_delivery_outbox", {
  ...outboxColumnsV012,
  queuedByPersonId: text("queued_by_person_id"),
});

const OUTBOX_INVITATION_INDEX =
  "CREATE INDEX invitation_delivery_outbox_invitation_id_idx ON invitation_delivery_outbox (invitation_id)";
const OUTBOX_STATUS_INDEX =
  "CREATE INDEX invitation_delivery_outbox_status_idx ON invitation_delivery_outbox (status)";
const OUTBOX_QUEUED_BY_INDEX =
  "CREATE INDEX invitation_delivery_outbox_queued_by_idx ON invitation_delivery_outbox (queued_by_person_id, created_at)";

export const createInvitationOutbox: MigrationEntry = {
  version: "012_create_invitation_outbox",
  migration: {
    up: async (schema) => {
      await schema.execute(createTableSql(invitationOutboxV012, schema.dialect));
      await schema.execute(OUTBOX_INVITATION_INDEX);
      await schema.execute(OUTBOX_STATUS_INDEX);
    },
    down: async (schema) => {
      await schema.execute(dropTableSql(invitationOutboxV012));
    },
  },
};

export const addOutboxQueuedBy: MigrationEntry = {
  version: "018_add_invitation_outbox_queued_by",
  migration: {
    up: async (schema) => {
      await schema.execute(
        "ALTER TABLE invitation_delivery_outbox ADD COLUMN queued_by_person_id TEXT",
      );
      await schema.execute(OUTBOX_QUEUED_BY_INDEX);
    },
    down: async (schema) => {
      await schema.execute("DROP INDEX invitation_delivery_outbox_queued_by_idx");
      await schema.execute(
        "ALTER TABLE invitation_delivery_outbox DROP COLUMN queued_by_person_id",
      );
    },
  },
};

/** One row per create or resend, so the send budget counts sends, not invitations. */
export const invitationSends = defineTable("invitation_sends", {
  id: text("id").primaryKey(),
  invitationId: text("invitation_id")
    .notNull()
    .references(() => invitations.id),
  /** The adult whose create or resend made this send; null on sends from before 018. */
  queuedByPersonId: text("queued_by_person_id"),
  createdAt: text("created_at").notNull(),
});

const INVITATION_EMAIL_STATUSES = [EMAIL_PENDING, EMAIL_SENT, EMAIL_FAILED, EMAIL_CANCELLED]
  .map((status) => `'${status}'`)
  .join(", ");

/**
 * Moves each invitation's email state and sealed payload onto the invitation
 * row, keeps every past send in `invitation_sends` for the budget, and drops
 * the outbox. Only a waiting outbox row for the invitation's current token on a
 * pending invitation is still owed: it becomes `pending` and due at once.
 */
export const moveInvitationEmailToRows: MigrationEntry = {
  version: "027_move_invitation_email_to_rows",
  migration: {
    up: async (schema) => {
      await schema.execute(
        `ALTER TABLE invitations ADD COLUMN email_status TEXT NOT NULL DEFAULT '${EMAIL_SENT}' CHECK (email_status IN (${INVITATION_EMAIL_STATUSES}))`,
      );
      await schema.execute(
        "ALTER TABLE invitations ADD COLUMN email_attempts INTEGER NOT NULL DEFAULT 0",
      );
      await schema.execute("ALTER TABLE invitations ADD COLUMN email_last_error TEXT");
      await schema.execute("ALTER TABLE invitations ADD COLUMN email_next_attempt_at TEXT");
      await schema.execute("ALTER TABLE invitations ADD COLUMN email_payload TEXT");
      await schema.execute(
        "UPDATE invitations SET email_payload = (SELECT invitation_delivery_outbox.encrypted_payload FROM invitation_delivery_outbox WHERE invitation_delivery_outbox.invitation_id = invitations.id AND invitation_delivery_outbox.status = 'pending' AND invitation_delivery_outbox.token_hash = invitations.token_hash ORDER BY invitation_delivery_outbox.created_at DESC LIMIT 1) WHERE invitations.status = 'pending'",
      );
      await schema.execute(
        `UPDATE invitations SET email_status = '${EMAIL_PENDING}', email_next_attempt_at = updated_at WHERE email_payload IS NOT NULL`,
      );
      await schema.execute(
        "CREATE INDEX invitations_email_due_idx ON invitations (email_status, email_next_attempt_at)",
      );
      await schema.execute(createTableSql(invitationSends, schema.dialect));
      await schema.execute(
        "INSERT INTO invitation_sends (id, invitation_id, queued_by_person_id, created_at) SELECT id, invitation_id, queued_by_person_id, created_at FROM invitation_delivery_outbox",
      );
      await schema.execute(
        "CREATE INDEX invitation_sends_invitation_id_idx ON invitation_sends (invitation_id)",
      );
      await schema.execute(
        "CREATE INDEX invitation_sends_queued_by_idx ON invitation_sends (queued_by_person_id, created_at)",
      );
      await schema.execute(dropTableSql(invitationOutboxV018));
    },
    down: async (schema) => {
      await schema.execute(createTableSql(invitationOutboxV018, schema.dialect));
      await schema.execute(OUTBOX_INVITATION_INDEX);
      await schema.execute(OUTBOX_STATUS_INDEX);
      await schema.execute(OUTBOX_QUEUED_BY_INDEX);
      await schema.execute(dropTableSql(invitationSends));
      await schema.execute("DROP INDEX invitations_email_due_idx");
      await schema.execute("ALTER TABLE invitations DROP COLUMN email_payload");
      await schema.execute("ALTER TABLE invitations DROP COLUMN email_next_attempt_at");
      await schema.execute("ALTER TABLE invitations DROP COLUMN email_last_error");
      await schema.execute("ALTER TABLE invitations DROP COLUMN email_attempts");
      await schema.execute("ALTER TABLE invitations DROP COLUMN email_status");
    },
  },
};

const sealedSchema = z.strictObject({
  version: z.literal(1),
  iv: z.string().min(1),
  ciphertext: z.string().min(1),
});

const deliverySchema = z.strictObject({
  idempotencyKey: z.string().min(1),
  invitationId: z.string().min(1),
  teamName: z.string().min(1),
  inviterDisplayName: z.string().min(1),
  invitedRole: z.enum(["owner", "adult"]),
  recipient: recipientBindingSchema,
  inviteUrl: z.string().startsWith("/invite#"),
  linkOrigin: z.string().startsWith("https://").optional(),
});

export interface InvitationPayloadCipher {
  seal(delivery: InviteDelivery): Promise<string>;
  open(sealed: string): Promise<InviteDelivery>;
}

function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function ownedBytes(value: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(value.byteLength);
  copy.set(value);
  return copy;
}

function base64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  return ownedBytes(Buffer.from(value, "base64"));
}

/** AES-256-GCM keeps raw invitation tokens and recipient addresses out of SQL. */
export function aesGcmInvitationPayloadCipher(secret: Uint8Array): InvitationPayloadCipher {
  if (secret.byteLength !== 32) {
    throw new Error("Invitation payload encryption key must contain exactly 32 bytes.");
  }

  const key = crypto.subtle.importKey("raw", ownedBytes(secret), "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  return {
    async seal(delivery) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ciphertext = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv },
        await key,
        encoder.encode(JSON.stringify(delivery)),
      );
      return JSON.stringify({
        version: 1,
        iv: bytesToBase64(iv),
        ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
      });
    },

    async open(sealed) {
      const envelope = sealedSchema.parse(JSON.parse(sealed));
      const plaintext = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: base64ToBytes(envelope.iv) },
        await key,
        base64ToBytes(envelope.ciphertext),
      );
      return deliverySchema.parse(JSON.parse(decoder.decode(plaintext)));
    },
  };
}

const INVITATION_SEND_WINDOW_MS = 24 * 60 * 60 * 1_000;
/** Invitation emails (creates and resends) one team may send per window. */
export const INVITATION_SENDS_PER_TEAM_PER_WINDOW = 100;
/**
 * Invitation emails one person's invitations may send per window, across
 * every team, so opening a new team does not reset the budget.
 */
export const INVITATION_SENDS_PER_PERSON_PER_WINDOW = 200;

/** The earliest send time that still counts against the budget at `nowMs`. */
export function invitationSendWindowStart(nowMs: number): string {
  return new Date(nowMs - INVITATION_SEND_WINDOW_MS).toISOString();
}

/** Counts sends, not invitation rows, so resends spend the same budget. */
export async function invitationSendLimitReached(
  tx: Db,
  scope: { readonly teamId: string; readonly personId: string },
  nowMs: number,
): Promise<boolean> {
  const windowStart = invitationSendWindowStart(nowMs);
  const teamSends = await tx
    .select()
    .from(invitationSends)
    .innerJoin(invitations, eq(invitationSends.invitationId, invitations.id))
    .where(and(gt(invitationSends.createdAt, windowStart), eq(invitations.teamId, scope.teamId)))
    .all();
  if (teamSends.length >= INVITATION_SENDS_PER_TEAM_PER_WINDOW) return true;
  const personSends = await tx
    .select()
    .from(invitationSends)
    .where(
      and(
        gt(invitationSends.createdAt, windowStart),
        eq(invitationSends.queuedByPersonId, scope.personId),
      ),
    )
    .all();
  return personSends.length >= INVITATION_SENDS_PER_PERSON_PER_WINDOW;
}

/** A settled invitation email keeps no sealed payload and no next attempt. */
export const CLEARED_EMAIL_SCHEDULE = { emailPayload: null, emailNextAttemptAt: null } as const;

/** The batch statement that stops an invitation's email still owed: `pending` becomes `cancelled`. */
export function cancelPendingEmail(db: Db, invitationId: string) {
  return db
    .update(invitations)
    .set({ emailStatus: EMAIL_CANCELLED, ...CLEARED_EMAIL_SCHEDULE })
    .where(and(eq(invitations.id, invitationId), eq(invitations.emailStatus, EMAIL_PENDING)));
}

export interface InvitationDeliveryIntent {
  readonly invitationId: string;
  readonly tokenHash: string;
  readonly delivery: InviteDelivery;
  /** The acting adult, charged against the per-person send budget. */
  readonly queuedByPersonId: string;
}

/** The invitation columns a create or resend writes in its own batch. */
export interface InvitationEmailColumns {
  readonly emailStatus: typeof EMAIL_PENDING;
  readonly emailAttempts: 0;
  readonly emailLastError: null;
  readonly emailNextAttemptAt: string;
  readonly emailPayload: string;
}

export interface InvitationEmail {
  /** Seals one delivery intent into the invitation columns its batch writes. */
  seal(intent: InvitationDeliveryIntent): Promise<InvitationEmailColumns>;
  /** The send-log insert for the same batch. */
  recordSend(db: Db, intent: InvitationDeliveryIntent): BatchQuery<{ changes: number }>;
  /** Sends the committed invitation's email once: awaited, or after the response. */
  sendAfterCommit(invitationId: string, sendOptions?: SendOptions): Promise<void>;
  /** Sends one pending invitation's email if it is due; never throws. */
  deliver(invitationId: string): Promise<EmailAttemptOutcome>;
  /** Claims up to a batch of due pending invitations and sends each once. */
  retryPendingEmail(nowMs?: number): Promise<EmailRetryReport>;
}

export interface InvitationEmailOptions {
  readonly sql: SqlDatabase;
  readonly dialect?: Dialect;
  readonly deliverer: InviteDeliverer;
  readonly cipher: InvitationPayloadCipher;
  readonly clock?: () => number;
  readonly inlineSendTimeoutMs?: number;
  /** Receives only the invitation id; never the payload or its recipient. */
  readonly onEmailFailed?: (invitationId: string) => void;
  /** An unexpected error around a send (a database read); never a provider failure. */
  readonly onDeliveryError: (error: unknown) => void;
}

type InvitationRow = InferRow<typeof invitations>;

function deliveryKey(invitationId: string, tokenHash: string): string {
  return `invitation:${invitationId}:${tokenHash}`;
}

function recipientMatchesInvitation(delivery: InviteDelivery, invitation: InvitationRow) {
  return delivery.recipient.kind === "verified_email"
    ? invitation.recipientKind === "verified_email" &&
        invitation.recipientEmail === delivery.recipient.email
    : invitation.recipientKind === "confirmed_person" &&
        invitation.recipientPersonId === delivery.recipient.personId;
}

/**
 * A send runs with no request, so it has no request tenant: it rechecks the
 * inviter inside the team's own organization. The request that wrote the
 * pending email was already scoped to the request organization.
 */
async function emailTeamScope(db: Db, teamId: string): Promise<TeamScope | undefined> {
  const row = await db.select().from(teams).where(eq(teams.id, teamId)).get();
  return row === undefined ? undefined : { teamId, organizationId: row.organizationId };
}

/** The inviter may still send from this team: an active owner with an active account. */
async function inviterStillSends(db: Db, invitation: InvitationRow) {
  const scope = await emailTeamScope(db, invitation.teamId);
  const team =
    scope === undefined
      ? undefined
      : await ownedActiveTeam(db, scope, invitation.createdByPersonId);
  if (team === undefined) return undefined;
  const inviter = await db
    .select()
    .from(people)
    .where(eq(people.id, invitation.createdByPersonId))
    .get();
  if (inviter === undefined || inviter.status !== "active") return undefined;
  const inviterAccount = await db
    .select()
    .from(accounts)
    .where(eq(accounts.personId, invitation.createdByPersonId))
    .get();
  if (inviterAccount === undefined || inviterAccount.status !== "active") return undefined;
  return { teamName: team.name, inviterDisplayName: inviter.displayName };
}

export function createInvitationEmail(options: InvitationEmailOptions): InvitationEmail {
  const clock = options.clock ?? Date.now;
  const db = createDb(
    options.sql,
    options.dialect === undefined ? {} : { dialect: options.dialect },
  );

  function reportFailed(id: string): void {
    try {
      options.onEmailFailed?.(id);
    } catch {
      // A broken observer must not change a stored invitation.
    }
  }

  function stillOwed(invitation: InvitationRow, attempts: number) {
    return and(
      eq(invitations.id, invitation.id),
      eq(invitations.tokenHash, invitation.tokenHash),
      eq(invitations.emailStatus, EMAIL_PENDING),
      eq(invitations.emailAttempts, attempts),
    );
  }

  async function settle(
    invitation: InvitationRow,
    attempts: number,
    emailStatus: typeof EMAIL_SENT | typeof EMAIL_FAILED | typeof EMAIL_CANCELLED,
    emailLastError: string | null,
  ): Promise<boolean> {
    const settled = await db
      .update(invitations)
      .set({ emailStatus, emailLastError, ...CLEARED_EMAIL_SCHEDULE })
      .where(stillOwed(invitation, attempts))
      .run();
    return settled.changes === 1;
  }

  async function failForGood(
    invitation: InvitationRow,
    attempts: number,
    code: string | null,
  ): Promise<EmailAttemptOutcome> {
    if (!(await settle(invitation, attempts, EMAIL_FAILED, code))) return "skipped";
    reportFailed(invitation.id);
    return "failed";
  }

  async function cancel(invitation: InvitationRow, attempts: number) {
    await settle(invitation, attempts, EMAIL_CANCELLED, null);
    return "cancelled" as const;
  }

  async function attempt(invitation: InvitationRow, nowMs: number): Promise<EmailAttemptOutcome> {
    const nowIso = new Date(nowMs).toISOString();
    const payload = invitation.emailPayload;
    if (invitation.status !== "pending" || invitation.expiresAt <= nowIso || payload === null) {
      return cancel(invitation, invitation.emailAttempts);
    }
    if (!hasEmailAttemptLeft(invitation.emailAttempts)) {
      return failForGood(invitation, invitation.emailAttempts, invitation.emailLastError);
    }

    const attempts = invitation.emailAttempts + 1;
    const claim = await db
      .update(invitations)
      .set({ emailAttempts: attempts, emailNextAttemptAt: nextEmailAttemptAt(nowMs, attempts) })
      .where(
        and(
          stillOwed(invitation, invitation.emailAttempts),
          lt(invitations.emailAttempts, MAX_EMAIL_ATTEMPTS),
          eq(invitations.status, "pending"),
          gt(invitations.expiresAt, nowIso),
          lte(invitations.emailNextAttemptAt, nowIso),
        ),
      )
      .run();
    if (claim.changes !== 1) return "skipped";

    const sender = await inviterStillSends(db, invitation);
    if (sender === undefined) return cancel(invitation, attempts);

    let delivery: InviteDelivery;
    try {
      delivery = await options.cipher.open(payload);
    } catch (error) {
      return failForGood(invitation, attempts, emailErrorCode(error));
    }
    const deliveredTokenHash = await hashBearerToken(delivery.inviteUrl.slice("/invite#".length));
    if (
      delivery.idempotencyKey !== deliveryKey(invitation.id, invitation.tokenHash) ||
      delivery.invitationId !== invitation.id ||
      deliveredTokenHash !== invitation.tokenHash
    ) {
      return failForGood(invitation, attempts, "PAYLOAD_MISMATCH");
    }
    if (
      delivery.invitedRole !== invitation.invitedRole ||
      !recipientMatchesInvitation(delivery, invitation)
    ) {
      return cancel(invitation, attempts);
    }

    try {
      await options.deliverer.deliver({ ...delivery, ...sender });
    } catch (error) {
      const code = emailErrorCode(error);
      if (isLastEmailAttempt(attempts)) return failForGood(invitation, attempts, code);
      await db
        .update(invitations)
        .set({ emailLastError: code })
        .where(stillOwed(invitation, attempts))
        .run();
      return "retry";
    }
    await settle(invitation, attempts, EMAIL_SENT, null);
    return "sent";
  }

  async function deliver(invitationId: string, nowMs = clock()): Promise<EmailAttemptOutcome> {
    try {
      const invitation = await db
        .select()
        .from(invitations)
        .where(eq(invitations.id, invitationId))
        .get();
      if (invitation === undefined || invitation.emailStatus !== EMAIL_PENDING) return "skipped";
      return await attempt(invitation, nowMs);
    } catch (error) {
      try {
        options.onDeliveryError(error);
      } catch {
        // A broken observer must not change a stored invitation.
      }
      return "skipped";
    }
  }

  return {
    async seal(intent) {
      const encryptedPayload = await options.cipher.seal({
        ...intent.delivery,
        idempotencyKey: deliveryKey(intent.invitationId, intent.tokenHash),
      });
      return {
        emailStatus: EMAIL_PENDING,
        emailAttempts: 0,
        emailLastError: null,
        emailNextAttemptAt: new Date(clock()).toISOString(),
        emailPayload: encryptedPayload,
      };
    },
    recordSend(target, intent) {
      return target.insert(invitationSends).values({
        id: `invitation_send_${crypto.randomUUID()}`,
        invitationId: intent.invitationId,
        queuedByPersonId: intent.queuedByPersonId,
        createdAt: new Date(clock()).toISOString(),
      });
    },
    sendAfterCommit: (invitationId, sendOptions = {}) =>
      sendAfterCommit(
        deliver(invitationId),
        sendOptions,
        options.inlineSendTimeoutMs ?? INLINE_SEND_TIMEOUT_MS,
      ),
    deliver: (invitationId) => deliver(invitationId),
    async retryPendingEmail(nowMs = clock()) {
      const due = await db
        .select()
        .from(invitations)
        .where(
          and(
            eq(invitations.emailStatus, EMAIL_PENDING),
            lte(invitations.emailNextAttemptAt, new Date(nowMs).toISOString()),
          ),
        )
        .orderBy(invitations.emailNextAttemptAt)
        .limit(EMAIL_RETRY_BATCH_SIZE)
        .all();
      const outcomes: EmailAttemptOutcome[] = [];
      for (const invitation of due) outcomes.push(await deliver(invitation.id, nowMs));
      return emailRetryReport(outcomes);
    },
  };
}
