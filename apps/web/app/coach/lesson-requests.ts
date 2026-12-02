import {
  and,
  createDb,
  createTableSql,
  defineTable,
  dropTableSql,
  eq,
  integer,
  lt,
  lte,
  text,
} from "@lesto/db";
import type { Dialect, InferRow, SqlDatabase } from "@lesto/db";
import type { MigrationEntry } from "@lesto/migrate";

import type { EmailTransport } from "../lib/server/email";
import {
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
} from "../lib/server/email-status";
import type {
  EmailAttemptOutcome,
  EmailRetryReport,
  SendOptions,
} from "../lib/server/email-status";
import { quotedEmailText } from "../lib/server/invite-email";
import { BOOKING_FIELD_MAX_LENGTH } from "./booking-form";
import type { LessonRequestInput } from "./booking-form";
import { coachTitle, lessonTypes } from "./content";

export const LESSON_REQUEST_EMAIL_SUBJECT = "New lesson request";

const lessonRequestColumnsV019 = {
  id: text("id").primaryKey(),
  parentName: text("parent_name").notNull(),
  parentEmail: text("parent_email").notNull(),
  phone: text("phone"),
  playerAge: integer("player_age").notNull(),
  lessonType: text("lesson_type").notNull(),
  city: text("city").notNull(),
  preferredTimes: text("preferred_times").notNull(),
  notes: text("notes"),
  createdAt: text("created_at").notNull(),
};
const lessonRequestsV019 = defineTable("lesson_requests", lessonRequestColumnsV019);

const lessonRequestOutboxV019 = defineTable("lesson_request_outbox", {
  id: text("id").primaryKey(),
  lessonRequestId: text("lesson_request_id")
    .notNull()
    .references(() => lessonRequestsV019.id),
  deliveryKey: text("delivery_key").notNull().unique(),
  status: text("status").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
  queuedAt: text("queued_at"),
  deliveredAt: text("delivered_at"),
});

export const lessonRequests = defineTable("lesson_requests", {
  ...lessonRequestColumnsV019,
  emailStatus: text("email_status").notNull(),
  emailAttempts: integer("email_attempts").notNull().default(0),
  emailLastError: text("email_last_error"),
  emailNextAttemptAt: text("email_next_attempt_at"),
});

export const createLessonRequests: MigrationEntry = {
  version: "019_create_lesson_requests",
  migration: {
    up: async (schema) => {
      await schema.execute(createTableSql(lessonRequestsV019, schema.dialect));
      await schema.execute(createTableSql(lessonRequestOutboxV019, schema.dialect));
      await schema.execute(
        "CREATE INDEX lesson_request_outbox_status_idx ON lesson_request_outbox (status)",
      );
    },
    down: async (schema) => {
      await schema.execute(dropTableSql(lessonRequestOutboxV019));
      await schema.execute(dropTableSql(lessonRequestsV019));
    },
  },
};

/**
 * Moves each request's email state onto its own row and drops the outbox. A
 * request whose outbox row still waits (never queued, or retired by the old
 * queue) becomes `pending` and due at once; every other request is `sent`.
 */
export const moveLessonRequestEmailToRows: MigrationEntry = {
  version: "026_move_lesson_request_email_to_rows",
  migration: {
    up: async (schema) => {
      await schema.execute(
        `ALTER TABLE lesson_requests ADD COLUMN email_status TEXT NOT NULL DEFAULT '${EMAIL_SENT}' CHECK (email_status IN ('${EMAIL_PENDING}', '${EMAIL_SENT}', '${EMAIL_FAILED}'))`,
      );
      await schema.execute(
        "ALTER TABLE lesson_requests ADD COLUMN email_attempts INTEGER NOT NULL DEFAULT 0",
      );
      await schema.execute("ALTER TABLE lesson_requests ADD COLUMN email_last_error TEXT");
      await schema.execute("ALTER TABLE lesson_requests ADD COLUMN email_next_attempt_at TEXT");
      await schema.execute(
        `UPDATE lesson_requests SET email_status = '${EMAIL_PENDING}', email_next_attempt_at = created_at WHERE EXISTS (SELECT 1 FROM lesson_request_outbox WHERE lesson_request_outbox.lesson_request_id = lesson_requests.id AND lesson_request_outbox.status = 'pending')`,
      );
      await schema.execute(
        "CREATE INDEX lesson_requests_email_due_idx ON lesson_requests (email_status, email_next_attempt_at)",
      );
      await schema.execute(dropTableSql(lessonRequestOutboxV019));
    },
    down: async (schema) => {
      await schema.execute(createTableSql(lessonRequestOutboxV019, schema.dialect));
      await schema.execute(
        "CREATE INDEX lesson_request_outbox_status_idx ON lesson_request_outbox (status)",
      );
      await schema.execute("DROP INDEX lesson_requests_email_due_idx");
      await schema.execute("ALTER TABLE lesson_requests DROP COLUMN email_next_attempt_at");
      await schema.execute("ALTER TABLE lesson_requests DROP COLUMN email_last_error");
      await schema.execute("ALTER TABLE lesson_requests DROP COLUMN email_attempts");
      await schema.execute("ALTER TABLE lesson_requests DROP COLUMN email_status");
    },
  },
};

type LessonRequestRow = InferRow<typeof lessonRequests>;

/** Where a lesson request email goes. Both halves come from runtime configuration. */
export interface LessonRequestDelivery {
  readonly transport: EmailTransport;
  readonly to: string;
}

export interface LessonRequestOperations {
  /** Stores the request as `pending` in one insert, then sends its email once. */
  record(request: LessonRequestInput, sendOptions?: SendOptions): Promise<string>;
  /** Sends one pending request's email if it is due; never throws. */
  deliver(id: string): Promise<EmailAttemptOutcome>;
  /** Claims up to a batch of due pending requests and sends each once. */
  retryPendingEmail(nowMs?: number): Promise<EmailRetryReport>;
}

export interface LessonRequestOptions {
  readonly sql: SqlDatabase;
  readonly dialect?: Dialect;
  readonly clock?: () => number;
  readonly delivery?: LessonRequestDelivery;
  readonly inlineSendTimeoutMs?: number;
  /** Receives only the request id; never the request or its contents. */
  readonly onEmailFailed?: (lessonRequestId: string) => void;
  /** An unexpected error around a send (a database read); never a provider failure. */
  readonly onDeliveryError: (error: unknown) => void;
}

function lessonTypeName(id: string): string {
  return lessonTypes.find((lesson) => lesson.id === id)?.name ?? "Unknown";
}

function quoted(value: string | null, field: keyof typeof BOOKING_FIELD_MAX_LENGTH): string {
  return value === null ? "(not given)" : quotedEmailText(value, BOOKING_FIELD_MAX_LENGTH[field]);
}

/**
 * Fixed copy first; every parent-typed value appears only in quotes. Free text
 * loses line breaks, URL separators and dots between words. The email address
 * and phone keep their characters so the coach can reply, because the form
 * schema already limits them to an address and to phone characters.
 */
export function lessonRequestEmailText(
  request: Omit<LessonRequestInput, "lessonType"> & { readonly lessonType: string },
): string {
  return [
    `A parent asked for a lesson on the ${coachTitle} site.`,
    "",
    `Lesson: ${lessonTypeName(request.lessonType)}`,
    `Player age: ${request.playerAge}`,
    `Parent: ${quoted(request.parentName, "parentName")}`,
    `Email: "${request.parentEmail}"`,
    `Phone: ${request.phone === null ? "(not given)" : `"${request.phone}"`}`,
    `City: ${quoted(request.city, "city")}`,
    `Days and times: ${quoted(request.preferredTimes, "preferredTimes")}`,
    `Notes: ${quoted(request.notes, "notes")}`,
    "",
    "Reply to the parent by email to set a time and send a pay link.",
  ].join("\n");
}

export function createLessonRequestOperations(
  options: LessonRequestOptions,
): LessonRequestOperations {
  const clock = options.clock ?? Date.now;
  const db = createDb(
    options.sql,
    options.dialect === undefined ? {} : { dialect: options.dialect },
  );

  function reportFailed(id: string): void {
    try {
      options.onEmailFailed?.(id);
    } catch {
      // A broken observer must not change a stored request.
    }
  }

  function stillClaimed(id: string, attempts: number) {
    return and(
      eq(lessonRequests.id, id),
      eq(lessonRequests.emailStatus, EMAIL_PENDING),
      eq(lessonRequests.emailAttempts, attempts),
    );
  }

  async function failAtCap(request: LessonRequestRow): Promise<EmailAttemptOutcome> {
    const settled = await db
      .update(lessonRequests)
      .set({ emailStatus: EMAIL_FAILED })
      .where(stillClaimed(request.id, request.emailAttempts))
      .run();
    if (settled.changes !== 1) return "skipped";
    reportFailed(request.id);
    return "failed";
  }

  async function attempt(
    request: LessonRequestRow,
    delivery: LessonRequestDelivery,
    nowMs: number,
  ): Promise<EmailAttemptOutcome> {
    if (!hasEmailAttemptLeft(request.emailAttempts)) return failAtCap(request);
    const nowIso = new Date(nowMs).toISOString();
    const attempts = request.emailAttempts + 1;
    const claim = await db
      .update(lessonRequests)
      .set({ emailAttempts: attempts, emailNextAttemptAt: nextEmailAttemptAt(nowMs, attempts) })
      .where(
        and(
          stillClaimed(request.id, request.emailAttempts),
          lt(lessonRequests.emailAttempts, MAX_EMAIL_ATTEMPTS),
          lte(lessonRequests.emailNextAttemptAt, nowIso),
        ),
      )
      .run();
    if (claim.changes !== 1) return "skipped";

    try {
      await delivery.transport.send({
        to: delivery.to,
        subject: LESSON_REQUEST_EMAIL_SUBJECT,
        text: lessonRequestEmailText(request),
        replyTo: request.parentEmail,
      });
    } catch (error) {
      const failed = isLastEmailAttempt(attempts);
      await db
        .update(lessonRequests)
        .set({
          emailLastError: emailErrorCode(error),
          ...(failed ? { emailStatus: EMAIL_FAILED } : {}),
        })
        .where(stillClaimed(request.id, attempts))
        .run();
      if (!failed) return "retry";
      reportFailed(request.id);
      return "failed";
    }
    await db
      .update(lessonRequests)
      .set({ emailStatus: EMAIL_SENT, emailLastError: null })
      .where(stillClaimed(request.id, attempts))
      .run();
    return "sent";
  }

  async function deliver(id: string, nowMs = clock()): Promise<EmailAttemptOutcome> {
    const delivery = options.delivery;
    if (delivery === undefined) return "skipped";
    try {
      const request = await db.select().from(lessonRequests).where(eq(lessonRequests.id, id)).get();
      if (request === undefined || request.emailStatus !== EMAIL_PENDING) return "skipped";
      return await attempt(request, delivery, nowMs);
    } catch (error) {
      try {
        options.onDeliveryError(error);
      } catch {
        // A broken observer must not change a stored request.
      }
      return "skipped";
    }
  }

  return {
    async record(input, sendOptions = {}) {
      const id = `lesson_request_${crypto.randomUUID()}`;
      const createdAt = new Date(clock()).toISOString();
      await db
        .insert(lessonRequests)
        .values({
          id,
          ...input,
          createdAt,
          emailStatus: EMAIL_PENDING,
          emailAttempts: 0,
          emailLastError: null,
          emailNextAttemptAt: createdAt,
        })
        .run();
      await sendAfterCommit(
        deliver(id),
        sendOptions,
        options.inlineSendTimeoutMs ?? INLINE_SEND_TIMEOUT_MS,
      );
      return id;
    },
    deliver: (id) => deliver(id),
    async retryPendingEmail(nowMs = clock()) {
      if (options.delivery === undefined) return emailRetryReport([]);
      const due = await db
        .select()
        .from(lessonRequests)
        .where(
          and(
            eq(lessonRequests.emailStatus, EMAIL_PENDING),
            lte(lessonRequests.emailNextAttemptAt, new Date(nowMs).toISOString()),
          ),
        )
        .orderBy(lessonRequests.emailNextAttemptAt)
        .limit(EMAIL_RETRY_BATCH_SIZE)
        .all();
      const outcomes: EmailAttemptOutcome[] = [];
      for (const request of due) outcomes.push(await deliver(request.id, nowMs));
      return emailRetryReport(outcomes);
    },
  };
}
