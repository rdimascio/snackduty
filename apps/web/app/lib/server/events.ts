import type { Clock } from "./application-contracts";
/**
 * Events: recurring series with MATERIALIZED occurrences (ADR 0009).
 *
 * A series stores the human agreement — "practice, 5:00pm Tuesdays, America/
 * Los_Angeles, through June" — and every date it names becomes a durable
 * `event_occurrences` row in the same write batch, unique on
 * `(series_id, local_date)`. Attendance, cancellation, and (later) duties
 * attach to those rows, so nothing is ever computed-then-lost at read time.
 *
 * Time is wall time plus IANA zone on the series; each occurrence stores the
 * UTC instant that wall time means on ITS date (event-time.ts) — which is what
 * keeps a 5:00pm practice at 5:00pm local across a DST transition.
 *
 * A schedule edit replaces the definition and reconciles BY LOCAL DATE: kept
 * dates keep their occurrence row (same id — attendance and cancellation
 * survive, instants recomputed), new dates gain one, and a FUTURE date the new
 * schedule dropped is CANCELLED with the reserved reason below — never
 * deleted. Past occurrences are never touched by a removed date. A future date
 * that COMES BACK is reinstated when — and only when — it carries that
 * reserved reason: the machine cancel said "this date left the schedule", and
 * the date returning makes that false. An edit can therefore neither orphan
 * nor duplicate what already exists, and edit-then-undo is a round trip.
 *
 * Cancelling an occurrence is a STATE with a required reason; the row stays
 * visible and re-cancelling is an idempotent no-op that keeps the original
 * reason. A human cancellation is never reversed by a schedule edit, which is
 * why the cancel endpoint refuses the reserved reason. Nothing here deletes
 * history.
 */

import {
  and,
  createTableSql,
  defineTable,
  dropTableSql,
  eq,
  inList,
  isNull,
  rawChanges,
  text,
} from "@lesto/db";
import type { BatchQuery, Db } from "@lesto/db";
import type { MigrationEntry } from "@lesto/migrate";
import type { Context, Lesto } from "@lesto/web";
import {
  createEventInputSchema,
  createEventResponseSchema,
  attendanceStatusSchema,
  eventKindSchema,
  eventOccurrenceSchema,
  eventScheduleSchema,
  eventSeriesSchema,
  seasonEventsResponseSchema,
} from "@snackday/domain";
import type { CreateEventInput, EventSchedule } from "@snackday/domain";
import { z } from "zod";

import type { SessionService as Sessions } from "./application-contracts";
import { abortUnless, EvidenceChangedError, proofGuard, runGuardedBatch } from "./authorization";
import type { EvidenceProof, SqlGuard } from "./authorization";
import { activeApplicationActor } from "./coordination-actor";
import type {
  ApplicationActor,
  CoordinationOperations,
  CoordinationResult,
  CoordinationServices,
} from "./coordination-contracts";
import { dutySlots, newDutySlotRow, projectDutySlot, projectedDutySlot } from "./duties";
import { errorChain } from "./error-chain";
import { eventCreationReceipts } from "./event-creation-receipts";
import { instantFromWallTime, isValidTimeZone, scheduleDates } from "./event-time";
import { authenticatedAdult, people } from "./identity";
import {
  activeOccurrenceForOperation,
  activeSeasonForOperation,
  activeSeriesForOperation,
  authorizedActiveSeason,
  eventOccurrences,
  eventSeries,
} from "./occurrence-access";
import { participants } from "./roster";
import { readableActiveTeam, requestTeamScope, teamAccess } from "./teams";
import type { TeamScope } from "./teams";
import { requestOrganizationId } from "../../tenant/tenant";

export { eventOccurrences, eventSeries } from "./occurrence-access";

// One row per (occurrence, child): the child's current answer, upserted.
// `recorded_by_person_id` is an AUDIT column — which adult wrote the row —
// and is never projected to any reader.
export const eventAttendance = defineTable("event_attendance", {
  id: text("id").primaryKey(),
  occurrenceId: text("occurrence_id")
    .notNull()
    .references(() => eventOccurrences.id),
  participantId: text("participant_id")
    .notNull()
    .references(() => participants.id),
  status: text("status").notNull(),
  recordedByPersonId: text("recorded_by_person_id")
    .notNull()
    .references(() => people.id),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const createEvents: MigrationEntry = {
  version: "007_create_events",
  migration: {
    up: async (schema) => {
      await schema.execute(createTableSql(eventSeries, schema.dialect));
      await schema.execute(createTableSql(eventOccurrences, schema.dialect));
      await schema.execute(createTableSql(eventAttendance, schema.dialect));
      await schema.execute("CREATE INDEX event_series_team_id_idx ON event_series (team_id)");
      await schema.execute(
        "CREATE UNIQUE INDEX event_occurrences_series_local_date_idx ON event_occurrences (series_id, local_date)",
      );
      await schema.execute(
        "CREATE INDEX event_occurrences_team_starts_idx ON event_occurrences (team_id, starts_at_utc)",
      );
      await schema.execute(
        "CREATE UNIQUE INDEX event_attendance_occurrence_participant_idx ON event_attendance (occurrence_id, participant_id)",
      );
    },
    down: async (schema) => {
      await schema.execute(dropTableSql(eventAttendance));
      await schema.execute(dropTableSql(eventOccurrences));
      await schema.execute(dropTableSql(eventSeries));
    },
  },
};

/**
 * The whole-series materialization bound (ADR 0009): a schedule may not name
 * more dates than this. Practically generous — a 6-month season of daily
 * events fits — and it keeps "create a series" a bounded write.
 */
export const MAX_SERIES_OCCURRENCES = 200;

/**
 * The reason a schedule edit writes onto a future occurrence it dropped, and
 * the marker that lets a later edit reinstate that occurrence when the date
 * returns. It must therefore mean "the machine did this" and nothing else — a
 * human who typed it would have their cancellation silently undone, so the
 * cancel endpoint refuses it.
 */
export const RESCHEDULE_CANCEL_REASON = "Removed by schedule change";

export const eventSeriesInputSchema = z.strictObject({
  title: z.string().trim().min(1, "Event title is required.").max(200),
  kind: eventKindSchema,
  location: z.string().trim().min(1).max(200).optional(),
  notes: z.string().trim().min(1).max(2_000).optional(),
  schedule: eventScheduleSchema,
});

const seasonTargetSchema = z.strictObject({
  teamId: z.string().trim().min(1),
  seasonId: z.string().trim().min(1),
});
const createEventCommandSchema = seasonTargetSchema.extend({ input: createEventInputSchema });

export const cancelOccurrenceInputSchema = z.strictObject({
  reason: z.string().trim().min(1, "A cancellation reason is required.").max(500),
});

export const recordAttendanceInputSchema = z.strictObject({
  participantId: z.string().trim().min(1),
  status: attendanceStatusSchema,
});

const unauthorized = { error: "authentication required" } as const;
const teamNotFound = { error: "team not found" } as const;
const eventNotFound = { error: "event not found" } as const;
const reservedCancelReason = {
  error:
    "That cancellation reason is reserved for schedule changes. Describe this cancellation in your own words.",
  code: "reserved_cancellation_reason",
} as const;

interface SeriesRow {
  id: string;
  teamId: string;
  seasonId: string;
  title: string;
  kind: string;
  location: string | null;
  notes: string | null;
  timeZone: string;
  localTime: string;
  durationMinutes: number;
  frequency: string;
  byWeekday: string | null;
  startDate: string;
  untilDate: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
}

interface OccurrenceRow {
  id: string;
  seriesId: string;
  teamId: string;
  localDate: string;
  startsAtUtc: string;
  durationMinutes: number;
  status: string;
  cancelledReason: string | null;
  cancelledAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export function projectEventSeries(row: SeriesRow) {
  return eventSeriesSchema.parse({
    id: row.id,
    teamId: row.teamId,
    seasonId: row.seasonId,
    title: row.title,
    kind: row.kind,
    ...(row.location === null ? {} : { location: row.location }),
    ...(row.notes === null ? {} : { notes: row.notes }),
    timeZone: row.timeZone,
    localTime: row.localTime,
    durationMinutes: row.durationMinutes,
    frequency: row.frequency,
    ...(row.byWeekday === null ? {} : { byWeekday: JSON.parse(row.byWeekday) as unknown }),
    startDate: row.startDate,
    ...(row.untilDate === null ? {} : { untilDate: row.untilDate }),
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

// Deliberately drops `teamId` (the caller addressed the team), `cancelledAt`
// (updatedAt tracks it), and carries the derived instant as `startsAt`.
export function projectEventOccurrence(row: OccurrenceRow) {
  return eventOccurrenceSchema.parse({
    id: row.id,
    seriesId: row.seriesId,
    localDate: row.localDate,
    startsAt: row.startsAtUtc,
    durationMinutes: row.durationMinutes,
    status: row.status,
    ...(row.cancelledReason === null ? {} : { cancelledReason: row.cancelledReason }),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

type ScheduleRejection =
  | { readonly code: "unknown_time_zone"; readonly error: string }
  | { readonly code: "no_occurrences"; readonly error: string }
  | { readonly code: "too_many_occurrences"; readonly error: string };

/**
 * The dates a schedule materializes, or the coded refusal the route answers as
 * a 422. Every rejection is value-free by construction — schedules carry no
 * child data, but the shape mirrors the roster import's coded refusals.
 */
export function materializableDates(
  schedule: EventSchedule,
): { ok: true; dates: string[] } | { ok: false; rejection: ScheduleRejection } {
  if (!isValidTimeZone(schedule.timeZone)) {
    return {
      ok: false,
      rejection: {
        error: "The time zone is not a known IANA zone name.",
        code: "unknown_time_zone",
      },
    };
  }

  const dates = scheduleDates(schedule, MAX_SERIES_OCCURRENCES + 1);
  if (dates.length === 0) {
    return {
      ok: false,
      rejection: {
        error:
          "This schedule names no dates: no selected weekday falls between its start and until dates.",
        code: "no_occurrences",
      },
    };
  }
  if (dates.length > MAX_SERIES_OCCURRENCES) {
    return {
      ok: false,
      rejection: {
        error: `This schedule names more than the ${MAX_SERIES_OCCURRENCES} occurrences one series may hold. Shorten the date range.`,
        code: "too_many_occurrences",
      },
    };
  }

  return { ok: true, dates };
}

function scheduleColumns(schedule: EventSchedule) {
  return {
    timeZone: schedule.timeZone,
    localTime: schedule.localTime,
    durationMinutes: schedule.durationMinutes,
    frequency: schedule.frequency,
    byWeekday: schedule.byWeekday === undefined ? null : JSON.stringify(schedule.byWeekday),
    startDate: schedule.startDate,
    untilDate: schedule.untilDate ?? null,
  };
}

function newOccurrenceRow(
  series: { id: string; teamId: string },
  schedule: EventSchedule,
  localDate: string,
  now: string,
): OccurrenceRow {
  return {
    id: `event_occurrence_${crypto.randomUUID()}`,
    seriesId: series.id,
    teamId: series.teamId,
    localDate,
    startsAtUtc: instantFromWallTime(localDate, schedule.localTime, schedule.timeZone),
    durationMinutes: schedule.durationMinutes,
    status: "scheduled",
    cancelledReason: null,
    cancelledAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

/** Every occurrence of one series, ascending by date — the one read order. */
export async function seriesOccurrenceRows(tx: Db, seriesId: string): Promise<OccurrenceRow[]> {
  const rows = await tx
    .select()
    .from(eventOccurrences)
    .where(eq(eventOccurrences.seriesId, seriesId))
    .all();
  rows.sort(
    (left, right) =>
      left.localDate.localeCompare(right.localDate) || left.id.localeCompare(right.id),
  );
  return rows;
}

const operationError = <C extends string>(
  status: 400 | 401 | 404 | 409 | 422,
  code: C,
  error: string,
): CoordinationResult<never> => ({ ok: false, status, body: { error, code } });

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function canonicalEventInput(input: CreateEventInput): string {
  return JSON.stringify({
    title: input.title,
    kind: input.kind,
    location: input.location ?? null,
    notes: input.notes ?? null,
    schedule: {
      timeZone: input.schedule.timeZone,
      localTime: input.schedule.localTime,
      durationMinutes: input.schedule.durationMinutes,
      frequency: input.schedule.frequency,
      byWeekday: input.schedule.byWeekday ?? null,
      startDate: input.schedule.startDate,
      untilDate: input.schedule.untilDate ?? null,
    },
    snackDuty:
      input.snackDuty === undefined
        ? null
        : {
            label: input.snackDuty.label,
            instructions: input.snackDuty.instructions ?? null,
          },
  });
}

async function eventCreationReceipt(
  db: Db,
  actor: ApplicationActor,
  target: { teamId: string; seasonId: string },
  requestId: string,
) {
  return db
    .select()
    .from(eventCreationReceipts)
    .where(
      and(
        eq(eventCreationReceipts.actorAccountId, actor.accountId),
        eq(eventCreationReceipts.teamId, target.teamId),
        eq(eventCreationReceipts.seasonId, target.seasonId),
        eq(eventCreationReceipts.requestId, requestId),
      ),
    )
    .get();
}

/**
 * Whether `error`, or a cause under it, is the UNIQUE index `index` on `table`
 * refusing a row. SQLite names the table in its message; Postgres names the
 * index in its `constraint` field and its message.
 */
export function isUniqueViolation(error: unknown, table: string, index: string): boolean {
  return errorChain(error).some((link) => {
    if (!(link instanceof Error)) return false;
    const fields = link as { readonly code?: unknown; readonly constraint?: unknown };
    const sqlite = link.message.includes(`UNIQUE constraint failed: ${table}.`);
    const postgres =
      fields.code === POSTGRES_UNIQUE_VIOLATION &&
      (fields.constraint === index || link.message.includes(`"${index}"`));
    return sqlite || postgres;
  });
}

const POSTGRES_UNIQUE_VIOLATION = "23505";
const EVENT_CREATION_RECEIPTS_TABLE = "event_creation_receipts";
const EVENT_CREATION_RECEIPTS_REQUEST_INDEX = "event_creation_receipts_request_idx";
const EVENT_OCCURRENCES_TABLE = "event_occurrences";
const EVENT_OCCURRENCES_SERIES_DATE_INDEX = "event_occurrences_series_local_date_idx";

/** A batch that tried to write a second receipt for one request key; nothing was written. */
function isDuplicateReceipt(error: unknown): boolean {
  return isUniqueViolation(
    error,
    EVENT_CREATION_RECEIPTS_TABLE,
    EVENT_CREATION_RECEIPTS_REQUEST_INDEX,
  );
}

/** A batch that tried to add an occurrence on a date the series already holds; nothing was written. */
function isDuplicateOccurrenceDate(error: unknown): boolean {
  return isUniqueViolation(error, EVENT_OCCURRENCES_TABLE, EVENT_OCCURRENCES_SERIES_DATE_INDEX);
}

/** A guarded write runs once, and once more with fresh reads when its evidence or state changed. */
const GUARDED_WRITE_ATTEMPTS = 2;

/** Bound per state check statement: five parameters a row keeps each statement under D1's 100. */
const OCCURRENCE_CHECKS_PER_STATEMENT = 15;

const STATE_CHANGED = Symbol("state changed");

async function createdEventResponse(
  db: Db,
  actor: ApplicationActor,
  receipt: NonNullable<Awaited<ReturnType<typeof eventCreationReceipt>>>,
) {
  const resolved = await activeSeriesForOperation(db, actor.personId, "team.operations.manage", {
    teamId: receipt.teamId,
    seriesId: receipt.seriesId,
    organizationId: actor.organizationId,
  });
  if (resolved === undefined || resolved.series.seasonId !== receipt.seasonId) return;

  const occurrences = await seriesOccurrenceRows(db, resolved.series.id);
  const duty =
    receipt.dutySlotId === null
      ? undefined
      : await projectedDutySlot(db, receipt.teamId, undefined, receipt.dutySlotId);
  if (
    receipt.dutySlotId !== null &&
    (duty === undefined || !occurrences.some((occurrence) => occurrence.id === duty.occurrenceId))
  ) {
    throw new Error("Event creation receipt refers to a missing duty slot.");
  }

  return createEventResponseSchema.parse({
    series: projectEventSeries(resolved.series),
    occurrences: occurrences.map(projectEventOccurrence),
    dutySlots: duty === undefined ? [] : [duty],
  });
}

type CreateEventOutcome = Awaited<ReturnType<CoordinationOperations["createEvent"]>>;

type EventCreateAuthorization =
  | { readonly ok: false; readonly refusal: CoordinationResult<never> }
  | {
      readonly ok: true;
      readonly actor: ApplicationActor;
      readonly teamId: string;
      readonly seasonId: string;
      readonly proofs: readonly EvidenceProof[];
    };

/** Every check an event creation runs before it writes, from the actor on. */
async function authorizeEventCreate(
  db: Db,
  candidateActor: ApplicationActor,
  target: { readonly teamId: string; readonly seasonId: string },
): Promise<EventCreateAuthorization> {
  const actor = await activeApplicationActor(db, candidateActor);
  if (actor === undefined) {
    return {
      ok: false,
      refusal: operationError(401, "authentication_required", "authentication required"),
    };
  }
  const teamRefusal = {
    ok: false,
    refusal: operationError(404, "team_not_found", "team not found"),
  } as const;
  const access = await teamAccess(
    db,
    { teamId: target.teamId, organizationId: actor.organizationId },
    actor.personId,
  );
  if (access === undefined || !access.capabilities.manage) return teamRefusal;
  const season = await authorizedActiveSeason(db, actor.personId, "team.operations.manage", {
    teamId: access.team.id,
    seasonId: target.seasonId,
    organizationId: actor.organizationId,
  });
  if (season === undefined) return teamRefusal;
  return {
    ok: true,
    actor,
    teamId: access.team.id,
    seasonId: season.season.id,
    proofs: [access.proof, season.proof],
  };
}

async function replayedEventCreate(
  db: Db,
  actor: ApplicationActor,
  receipt: NonNullable<Awaited<ReturnType<typeof eventCreationReceipt>>>,
  requestHash: string | undefined,
): Promise<CreateEventOutcome> {
  if (receipt.actorPersonId !== actor.personId || receipt.requestHash !== requestHash) {
    return operationError(
      409,
      "request_id_conflict",
      "requestId was already used for a different event",
    );
  }
  const response = await createdEventResponse(db, actor, receipt);
  if (response === undefined) return operationError(404, "event_not_found", "event not found");
  return { ok: true, value: response };
}

/**
 * One guarded batch writes the series, its occurrences, the optional duty slot
 * and the receipt. The receipt's UNIQUE request key decides a same-key race:
 * the losing batch rolls back whole and answers the winner's receipt.
 */
async function writeEventCreate(
  services: CoordinationServices,
  authorized: Extract<EventCreateAuthorization, { ok: true }>,
  command: {
    readonly input: CreateEventInput;
    readonly dates: readonly string[];
    readonly requestHash: string | undefined;
  },
): Promise<CreateEventOutcome | typeof STATE_CHANGED> {
  const { db } = services;
  const { actor, teamId, seasonId } = authorized;
  const { input, requestHash } = command;
  const receiptTarget = { teamId, seasonId };
  if (input.requestId !== undefined) {
    const receipt = await eventCreationReceipt(db, actor, receiptTarget, input.requestId);
    if (receipt !== undefined) return replayedEventCreate(db, actor, receipt, requestHash);
  }

  const now = new Date(services.clock()).toISOString();
  const [firstDate] = command.dates;
  const dutyOccurrenceUnavailable =
    firstDate === undefined ||
    instantFromWallTime(firstDate, input.schedule.localTime, input.schedule.timeZone) <= now;
  if (input.snackDuty !== undefined && dutyOccurrenceUnavailable) {
    return operationError(
      409,
      "event_occurrence_unavailable",
      "event occurrence is not available for duty assignment",
    );
  }

  const series: SeriesRow = {
    id: `event_series_${crypto.randomUUID()}`,
    teamId,
    seasonId,
    title: input.title,
    kind: input.kind,
    location: input.location ?? null,
    notes: input.notes ?? null,
    ...scheduleColumns(input.schedule),
    status: "active",
    createdAt: now,
    updatedAt: now,
  };
  const occurrences = command.dates.map((localDate) =>
    newOccurrenceRow(series, input.schedule, localDate, now),
  );
  const [firstOccurrence] = occurrences;
  if (input.snackDuty !== undefined && firstOccurrence === undefined) {
    throw new Error("Single event did not materialize.");
  }
  const duty =
    input.snackDuty === undefined || firstOccurrence === undefined
      ? undefined
      : newDutySlotRow({
          teamId,
          occurrenceId: firstOccurrence.id,
          input: input.snackDuty,
          actorPersonId: actor.personId,
          now,
        });
  const receipt =
    input.requestId === undefined || requestHash === undefined
      ? undefined
      : {
          id: `event_creation_receipt_${crypto.randomUUID()}`,
          actorAccountId: actor.accountId,
          actorPersonId: actor.personId,
          teamId,
          seasonId,
          requestId: input.requestId,
          requestHash,
          seriesId: series.id,
          dutySlotId: duty?.id ?? null,
          createdAt: now,
        };

  try {
    await runGuardedBatch(db, proofGuard(...authorized.proofs), [
      db.insert(eventSeries).values(series),
      ...occurrences.map((row) => db.insert(eventOccurrences).values(row)),
      ...(duty === undefined ? [] : [db.insert(dutySlots).values(duty)]),
      ...(receipt === undefined ? [] : [db.insert(eventCreationReceipts).values(receipt)]),
    ]);
  } catch (error) {
    if (error instanceof EvidenceChangedError) return STATE_CHANGED;
    if (input.requestId !== undefined && isDuplicateReceipt(error)) {
      const winner = await eventCreationReceipt(db, actor, receiptTarget, input.requestId);
      if (winner !== undefined) return replayedEventCreate(db, actor, winner, requestHash);
    }
    throw error;
  }

  return {
    ok: true,
    value: createEventResponseSchema.parse({
      series: projectEventSeries(series),
      occurrences: occurrences.map(projectEventOccurrence),
      dutySlots: duty === undefined ? [] : [projectDutySlot(duty, undefined)],
    }),
  };
}

export function createEventOperations(
  services: CoordinationServices,
): Pick<CoordinationOperations, "createEvent" | "listSeasonEvents"> {
  return {
    async createEvent(candidateActor, command) {
      const parsed = createEventCommandSchema.safeParse(command);
      if (!parsed.success) {
        return operationError(400, "invalid_request", "request body is invalid");
      }

      const { teamId, seasonId, input } = parsed.data;
      const materialized = materializableDates(input.schedule);
      if (!materialized.ok) {
        return operationError(422, materialized.rejection.code, materialized.rejection.error);
      }
      const requestHash =
        input.requestId === undefined ? undefined : await sha256(canonicalEventInput(input));

      const target = { teamId, seasonId };
      for (let attempt = 0; attempt < GUARDED_WRITE_ATTEMPTS; attempt += 1) {
        const authorized = await authorizeEventCreate(services.db, candidateActor, target);
        if (!authorized.ok) return authorized.refusal;
        const outcome = await writeEventCreate(services, authorized, {
          input,
          dates: materialized.dates,
          requestHash,
        });
        if (outcome !== STATE_CHANGED) return outcome;
      }
      return operationError(404, "team_not_found", "team not found");
    },

    async listSeasonEvents(candidateActor, targetInput) {
      const target = seasonTargetSchema.safeParse(targetInput);
      if (!target.success) return operationError(400, "invalid_request", "request is invalid");

      const { db } = services;
      const actor = await activeApplicationActor(db, candidateActor);
      if (actor === undefined) {
        return operationError(401, "authentication_required", "authentication required");
      }
      const scope = { teamId: target.data.teamId, organizationId: actor.organizationId };
      const team = await readableActiveTeam(db, scope, actor.personId);
      if (team === undefined) return operationError(404, "team_not_found", "team not found");
      const season = await activeSeasonForOperation(db, actor.personId, "season.read", {
        ...target.data,
        organizationId: actor.organizationId,
      });
      if (season === undefined) return operationError(404, "team_not_found", "team not found");
      return {
        ok: true,
        value: seasonEventsResponseSchema.parse({
          events: await loadSeasonEvents(db, team.id, season.id),
        }),
      };
    },
  };
}

async function createSeries(
  c: Context<"/api/teams/:teamId/seasons/:seasonId/events">,
  db: Db,
  sessions: Sessions,
  clock: Clock,
) {
  const identity = await authenticatedAdult(db, sessions, c.header("cookie"));
  if (identity === undefined) return c.json(unauthorized, 401);

  const input = c.valid(createEventInputSchema);
  const outcome = await createEventOperations({ db, clock }).createEvent(
    {
      accountId: identity.account.id,
      personId: identity.person.id,
      organizationId: await requestOrganizationId(db, c),
    },
    { teamId: c.param("teamId"), seasonId: c.param("seasonId"), input },
  );
  if (!outcome.ok) {
    const body = ["authentication_required", "team_not_found", "event_not_found"].includes(
      outcome.body.code,
    )
      ? { error: outcome.body.error }
      : outcome.body;
    return c.json(body, outcome.status);
  }
  return c.json(outcome.value, 201);
}

/**
 * Whether a kept date's existing row comes back from a cancel. Only OUR
 * machine cancel is reversible, and only while the occurrence is still ahead
 * of us, so a human "field flooded" and everything already past survive an edit
 * untouched.
 *
 * The instant the row is moving TO decides, not the one it is moving from: the
 * same edit may change `localTime` or the zone, and reinstating on the stale
 * value would either mark a now-past occurrence `scheduled` or strand a
 * now-future one cancelled with a reason that is no longer true.
 */
function reinstatesOnReturn(row: OccurrenceRow, startsAtUtc: string, now: string): boolean {
  return (
    row.status === "cancelled" &&
    row.cancelledReason === RESCHEDULE_CANCEL_REASON &&
    startsAtUtc > now
  );
}

interface OccurrenceExpectation {
  readonly id: string;
  readonly status: string;
  readonly cancelledReason: string | null;
  readonly startsAtUtc: string;
  readonly durationMinutes: number;
}

interface ReconcilePlan {
  readonly writes: readonly BatchQuery<unknown>[];
  readonly pinned: readonly OccurrenceExpectation[];
  readonly occurrences: readonly OccurrenceRow[];
  readonly occurrenceCount: number;
}

/** The row still holds the status and reason the reconcile read, so a write never undoes a newer cancel. */
function occurrenceAsRead(row: OccurrenceRow) {
  return and(
    eq(eventOccurrences.id, row.id),
    eq(eventOccurrences.status, row.status),
    row.cancelledReason === null
      ? isNull(eventOccurrences.cancelledReason)
      : eq(eventOccurrences.cancelledReason, row.cancelledReason),
  );
}

/**
 * The schedule-edit reconcile, keyed by local date (ADR 0009): kept dates keep
 * their row (attendance and cancellation state included) with time fields
 * recomputed; new dates gain a row; a FUTURE date the new schedule dropped is
 * cancelled with the reserved reason; past occurrences of dropped dates are
 * left exactly as history recorded them.
 *
 * A kept date whose row was cancelled BY A PREVIOUS EDIT is reinstated, so
 * drop-then-restore returns the series to where it started instead of stranding
 * cancelled rows the unique `(series_id, local_date)` index forbids replacing.
 *
 * The plan is computed in JS from one read and written as one batch.
 */
function reconcilePlan(
  db: Db,
  series: { id: string; teamId: string },
  schedule: EventSchedule,
  dates: readonly string[],
  existing: readonly OccurrenceRow[],
  now: string,
): ReconcilePlan {
  const existingByDate = new Map(existing.map((row) => [row.localDate, row] as const));
  const kept = new Set(dates);
  const writes: BatchQuery<unknown>[] = [];
  const pinned: OccurrenceExpectation[] = [];
  const after = new Map(existing.map((row) => [row.id, row] as const));
  let inserted = 0;

  for (const localDate of dates) {
    const row = existingByDate.get(localDate);
    if (row === undefined) {
      const added = newOccurrenceRow(series, schedule, localDate, now);
      writes.push(db.insert(eventOccurrences).values(added));
      pinned.push(added);
      after.set(added.id, added);
      inserted += 1;
      continue;
    }
    const startsAtUtc = instantFromWallTime(localDate, schedule.localTime, schedule.timeZone);
    const reinstate = reinstatesOnReturn(row, startsAtUtc, now);
    writes.push(
      db
        .update(eventOccurrences)
        .set({
          startsAtUtc,
          durationMinutes: schedule.durationMinutes,
          ...(reinstate ? { status: "scheduled", cancelledReason: null, cancelledAt: null } : {}),
          updatedAt: now,
        })
        .where(occurrenceAsRead(row)),
    );
    const moved: OccurrenceRow = {
      ...row,
      startsAtUtc,
      durationMinutes: schedule.durationMinutes,
      ...(reinstate ? { status: "scheduled", cancelledReason: null, cancelledAt: null } : {}),
      updatedAt: now,
    };
    pinned.push(moved);
    after.set(moved.id, moved);
  }

  for (const row of existing) {
    if (kept.has(row.localDate)) continue;
    if (row.status === "cancelled" || row.startsAtUtc <= now) {
      pinned.push(row);
      continue;
    }

    writes.push(
      db
        .update(eventOccurrences)
        .set({
          status: "cancelled",
          cancelledReason: RESCHEDULE_CANCEL_REASON,
          cancelledAt: now,
          updatedAt: now,
        })
        .where(occurrenceAsRead(row)),
    );
    const dropped: OccurrenceRow = {
      ...row,
      status: "cancelled",
      cancelledReason: RESCHEDULE_CANCEL_REASON,
      cancelledAt: now,
      updatedAt: now,
    };
    pinned.push(dropped);
    after.set(dropped.id, dropped);
  }

  const occurrences = [...after.values()].toSorted(
    (left, right) =>
      left.localDate.localeCompare(right.localDate) || left.id.localeCompare(right.id),
  );
  return { writes, pinned, occurrences, occurrenceCount: existing.length + inserted };
}

function allOf(guards: readonly SqlGuard[]): SqlGuard {
  return {
    sql: guards.map((guard) => guard.sql).join(" AND "),
    params: guards.flatMap((guard) => guard.params),
  };
}

function occurrenceIs(expected: OccurrenceExpectation): SqlGuard {
  const reason =
    expected.cancelledReason === null
      ? { sql: "event_occurrences.cancelled_reason IS NULL", params: [] }
      : { sql: "event_occurrences.cancelled_reason = ?", params: [expected.cancelledReason] };
  return {
    sql: `EXISTS (SELECT 1 FROM event_occurrences WHERE event_occurrences.id = ? AND event_occurrences.status = ? AND ${reason.sql} AND event_occurrences.starts_at_utc = ? AND event_occurrences.duration_minutes = ?)`,
    params: [
      expected.id,
      expected.status,
      ...reason.params,
      expected.startsAtUtc,
      expected.durationMinutes,
    ],
  };
}

function chunked<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    chunks.push(items.slice(start, start + size));
  }
  return chunks;
}

/**
 * The state the reconcile read, checked after its writes in the same batch:
 * the series is still this active series, it holds exactly the occurrences
 * the reconcile knew of plus the ones it added, and every row it wrote now
 * holds what it wrote. A skipped conditional write or a row another request
 * added fails a check and rolls the batch back.
 */
function reconcileStateChecks(series: SeriesRow, plan: ReconcilePlan): BatchQuery<unknown>[] {
  const seriesUnchanged = allOf([
    {
      sql: "EXISTS (SELECT 1 FROM event_series WHERE event_series.id = ? AND event_series.team_id = ? AND event_series.season_id = ? AND event_series.status = ?)",
      params: [series.id, series.teamId, series.seasonId, "active"],
    },
    {
      sql: "(SELECT COUNT(*) FROM event_occurrences WHERE event_occurrences.series_id = ?) = ?",
      params: [series.id, plan.occurrenceCount],
    },
  ]);
  return [
    abortUnless(seriesUnchanged),
    ...chunked(plan.pinned, OCCURRENCE_CHECKS_PER_STATEMENT).map((rows) =>
      abortUnless(allOf(rows.map(occurrenceIs))),
    ),
  ];
}

type SeriesEditAuthorization =
  | { readonly ok: false; readonly status: 404; readonly body: { readonly error: string } }
  | { readonly ok: true; readonly series: SeriesRow; readonly proofs: readonly EvidenceProof[] };

async function authorizeSeriesEdit(
  db: Db,
  personId: string,
  target: TeamScope & { readonly seriesId: string },
): Promise<SeriesEditAuthorization> {
  const access = await teamAccess(db, target, personId);
  if (access === undefined || !access.capabilities.manage) {
    return { ok: false, status: 404, body: teamNotFound };
  }
  const resolved = await activeSeriesForOperation(db, personId, "team.operations.manage", {
    teamId: access.team.id,
    seriesId: target.seriesId,
    organizationId: target.organizationId,
  });
  if (resolved === undefined) return { ok: false, status: 404, body: eventNotFound };
  return { ok: true, series: resolved.series, proofs: [access.proof, resolved.proof] };
}

/** One guarded batch: the series update, the reconcile writes, then the state checks. */
async function writeSeriesEdit(
  db: Db,
  authorized: Extract<SeriesEditAuthorization, { ok: true }>,
  input: z.infer<typeof eventSeriesInputSchema>,
  dates: readonly string[],
  now: string,
): Promise<{ series: SeriesRow; occurrences: readonly OccurrenceRow[] } | typeof STATE_CHANGED> {
  const { series } = authorized;
  const existing = await seriesOccurrenceRows(db, series.id);
  const plan = reconcilePlan(db, series, input.schedule, dates, existing, now);
  const edited = {
    title: input.title,
    kind: input.kind,
    location: input.location ?? null,
    notes: input.notes ?? null,
    ...scheduleColumns(input.schedule),
    updatedAt: now,
  };
  try {
    await runGuardedBatch(db, proofGuard(...authorized.proofs), [
      db.update(eventSeries).set(edited).where(eq(eventSeries.id, series.id)),
      ...plan.writes,
      ...reconcileStateChecks(series, plan),
    ]);
  } catch (error) {
    if (error instanceof EvidenceChangedError || isDuplicateOccurrenceDate(error)) {
      return STATE_CHANGED;
    }
    throw error;
  }
  return { series: { ...series, ...edited }, occurrences: plan.occurrences };
}

const seriesChanged = {
  error: "event series changed; reload and try again",
  code: "event_series_changed",
} as const;

async function updateSeries(
  c: Context<"/api/teams/:teamId/events/:seriesId/update">,
  db: Db,
  sessions: Sessions,
  clock: Clock,
) {
  const identity = await authenticatedAdult(db, sessions, c.header("cookie"));
  if (identity === undefined) return c.json(unauthorized, 401);

  const input = c.valid(eventSeriesInputSchema);
  const materialized = materializableDates(input.schedule);
  if (!materialized.ok) return c.json(materialized.rejection, 422);

  const target = {
    ...(await requestTeamScope(db, c, c.param("teamId"))),
    seriesId: c.param("seriesId"),
  };
  let personId = identity.person.id;
  for (let attempt = 0; attempt < GUARDED_WRITE_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      const identityNow = await authenticatedAdult(db, sessions, c.header("cookie"));
      if (identityNow === undefined) return c.json(unauthorized, 401);
      personId = identityNow.person.id;
    }
    const authorized = await authorizeSeriesEdit(db, personId, target);
    if (!authorized.ok) return c.json(authorized.body, authorized.status);

    const now = new Date(clock()).toISOString();
    const written = await writeSeriesEdit(db, authorized, input, materialized.dates, now);
    if (written === STATE_CHANGED) continue;

    return c.json({
      series: projectEventSeries(written.series),
      occurrences: written.occurrences.map((row) => projectEventOccurrence(row)),
    });
  }
  return c.json(seriesChanged, 409);
}

async function cancelOccurrence(
  c: Context<"/api/teams/:teamId/occurrences/:occurrenceId/cancel">,
  db: Db,
  sessions: Sessions,
  clock: Clock,
) {
  const identity = await authenticatedAdult(db, sessions, c.header("cookie"));
  if (identity === undefined) return c.json(unauthorized, 401);

  const input = c.valid(cancelOccurrenceInputSchema);
  // A human who typed the reconcile's machine-cancel marker would have their
  // cancellation undone by the next edit; the marker is not theirs to write.
  if (input.reason === RESCHEDULE_CANCEL_REASON) return c.json(reservedCancelReason, 422);

  const target = {
    ...(await requestTeamScope(db, c, c.param("teamId"))),
    occurrenceId: c.param("occurrenceId"),
  };
  const authorized = await authorizeOccurrenceCancel(db, identity.person.id, target);
  if (!authorized.ok) return c.json(authorized.body, authorized.status);
  const row = authorized.occurrence;
  // Cancelling an already-cancelled occurrence is an idempotent no-op that
  // PRESERVES a human's original reason: the caller's intent ("this must not
  // happen") already holds, and history is not rewritten. OUR marker is the
  // exception — it is a machine annotation, not history, and leaving it in
  // place would let the next schedule edit reinstate an occurrence a human
  // has now explicitly cancelled.
  if (cancelledByHuman(row)) return c.json({ occurrence: projectEventOccurrence(row) });

  const now = new Date(clock()).toISOString();
  const cancel = (proofs: readonly EvidenceProof[]) =>
    guardedHumanCancel({
      occurrenceId: row.id,
      reason: input.reason,
      now,
      proof: proofGuard(...proofs),
    });
  let [written] = await db.batch([cancel(authorized.proofs)]);
  if (written.changes === 0) {
    const identityNow = await authenticatedAdult(db, sessions, c.header("cookie"));
    if (identityNow === undefined) return c.json(unauthorized, 401);
    const reauthorized = await authorizeOccurrenceCancel(db, identityNow.person.id, target);
    if (!reauthorized.ok) return c.json(reauthorized.body, reauthorized.status);
    [written] = await db.batch([cancel(reauthorized.proofs)]);
  }
  const cancelled = await db
    .select()
    .from(eventOccurrences)
    .where(eq(eventOccurrences.id, row.id))
    .get();
  if (cancelled === undefined) return c.json(eventNotFound, 404);
  if (written.changes === 0 && !cancelledByHuman(cancelled)) return c.json(eventNotFound, 404);

  return c.json({ occurrence: projectEventOccurrence(cancelled) });
}

function cancelledByHuman(row: { status: string; cancelledReason: string | null }): boolean {
  return row.status === "cancelled" && row.cancelledReason !== RESCHEDULE_CANCEL_REASON;
}

function guardedHumanCancel(command: {
  readonly occurrenceId: string;
  readonly reason: string;
  readonly now: string;
  readonly proof: SqlGuard;
}) {
  return rawChanges(
    `UPDATE event_occurrences SET status = ?, cancelled_reason = ?, cancelled_at = ?, updated_at = ? WHERE event_occurrences.id = ? AND (event_occurrences.status <> ? OR event_occurrences.cancelled_reason = ?) AND ${command.proof.sql}`,
    [
      "cancelled",
      command.reason,
      command.now,
      command.now,
      command.occurrenceId,
      "cancelled",
      RESCHEDULE_CANCEL_REASON,
      ...command.proof.params,
    ],
  );
}

type OccurrenceCancelAuthorization =
  | { readonly ok: false; readonly status: 404; readonly body: { readonly error: string } }
  | {
      readonly ok: true;
      readonly occurrence: NonNullable<
        Awaited<ReturnType<typeof activeOccurrenceForOperation>>
      >["occurrence"];
      readonly proofs: readonly EvidenceProof[];
    };

async function authorizeOccurrenceCancel(
  db: Db,
  personId: string,
  target: TeamScope & { readonly occurrenceId: string },
): Promise<OccurrenceCancelAuthorization> {
  const access = await teamAccess(db, target, personId);
  if (access === undefined || !access.capabilities.manage) {
    return { ok: false, status: 404, body: teamNotFound };
  }
  const resolved = await activeOccurrenceForOperation(db, personId, "team.operations.manage", {
    teamId: access.team.id,
    occurrenceId: target.occurrenceId,
    organizationId: target.organizationId,
  });
  if (resolved === undefined) return { ok: false, status: 404, body: eventNotFound };
  return {
    ok: true,
    occurrence: resolved.occurrence,
    proofs: [access.proof, resolved.proof],
  };
}

/** Attendance folded to counts — the only attendance shape every reader gets. */
export interface AttendanceCounts {
  yes: number;
  no: number;
  maybe: number;
}

export function emptyAttendanceCounts(): AttendanceCounts {
  return { yes: 0, no: 0, maybe: 0 };
}

export async function attendanceCountsByOccurrence(
  db: Db,
  occurrenceIds: readonly string[],
): Promise<Map<string, AttendanceCounts>> {
  const counts = new Map<string, AttendanceCounts>(
    occurrenceIds.map((occurrenceId) => [occurrenceId, emptyAttendanceCounts()] as const),
  );
  if (occurrenceIds.length === 0) return counts;

  const rows = await db
    .select()
    .from(eventAttendance)
    .where(inList(eventAttendance.occurrenceId, [...occurrenceIds]))
    .all();
  for (const row of rows) {
    const bucket = counts.get(row.occurrenceId);
    if (bucket !== undefined) addAttendance(bucket, row.status);
  }

  return counts;
}

export function countAttendance(rows: readonly { status: string }[]): AttendanceCounts {
  const counts = emptyAttendanceCounts();
  for (const row of rows) addAttendance(counts, row.status);
  return counts;
}

function addAttendance(counts: AttendanceCounts, status: string): void {
  if (status === "yes") counts.yes += 1;
  else if (status === "no") counts.no += 1;
  else if (status === "maybe") counts.maybe += 1;
}

/**
 * The one events projection: every ACTIVE series on the team with its
 * occurrences (cancelled ones included — they are history, not absence) and
 * per-occurrence attendance COUNTS. Each distinct season is resolved through
 * the canonical policy. A caller's team selection is never authority.
 */
export async function loadTeamEvents(db: Db, scope: TeamScope, personId: string) {
  const { teamId, organizationId } = scope;
  const candidateSeriesRows = await db
    .select()
    .from(eventSeries)
    .where(and(eq(eventSeries.teamId, teamId), eq(eventSeries.status, "active")))
    .all();
  const readableSeason = new Map<string, boolean>();
  const seriesRows = [];
  for (const row of candidateSeriesRows) {
    let allowed = readableSeason.get(row.seasonId);
    if (allowed === undefined) {
      allowed =
        (await activeSeasonForOperation(db, personId, "season.read", {
          teamId,
          seasonId: row.seasonId,
          organizationId,
        })) !== undefined;
      readableSeason.set(row.seasonId, allowed);
    }
    if (allowed) seriesRows.push(row);
  }
  seriesRows.sort(
    (left, right) =>
      left.startDate.localeCompare(right.startDate) || left.id.localeCompare(right.id),
  );
  if (seriesRows.length === 0) return [];

  const occurrenceRows = await db
    .select()
    .from(eventOccurrences)
    .where(
      and(
        eq(eventOccurrences.teamId, teamId),
        inList(
          eventOccurrences.seriesId,
          seriesRows.map((row) => row.id),
        ),
      ),
    )
    .all();
  occurrenceRows.sort(
    (left, right) =>
      left.localDate.localeCompare(right.localDate) || left.id.localeCompare(right.id),
  );
  const counts = await attendanceCountsByOccurrence(
    db,
    occurrenceRows.map((row) => row.id),
  );

  return seriesRows.map((row) => ({
    series: projectEventSeries(row),
    occurrences: occurrenceRows
      .filter((occurrence) => occurrence.seriesId === row.id)
      .map((occurrence) => ({
        ...projectEventOccurrence(occurrence),
        attendance: counts.get(occurrence.id) ?? emptyAttendanceCounts(),
      })),
  }));
}

/** The selected-season projection used by native coordination. */
export async function loadSeasonEvents(db: Db, teamId: string, seasonId: string) {
  const seriesRows = await db
    .select()
    .from(eventSeries)
    .where(
      and(
        eq(eventSeries.teamId, teamId),
        eq(eventSeries.seasonId, seasonId),
        eq(eventSeries.status, "active"),
      ),
    )
    .all();
  seriesRows.sort(
    (left, right) =>
      left.startDate.localeCompare(right.startDate) || left.id.localeCompare(right.id),
  );
  if (seriesRows.length === 0) return [];

  const occurrenceRows = await db
    .select()
    .from(eventOccurrences)
    .where(
      and(
        eq(eventOccurrences.teamId, teamId),
        inList(
          eventOccurrences.seriesId,
          seriesRows.map((row) => row.id),
        ),
      ),
    )
    .all();
  occurrenceRows.sort(
    (left, right) =>
      left.localDate.localeCompare(right.localDate) || left.id.localeCompare(right.id),
  );
  const counts = await attendanceCountsByOccurrence(
    db,
    occurrenceRows.map((row) => row.id),
  );

  return seriesRows.map((row) => ({
    series: projectEventSeries(row),
    occurrences: occurrenceRows
      .filter((occurrence) => occurrence.seriesId === row.id)
      .map((occurrence) => ({
        ...projectEventOccurrence(occurrence),
        attendance: counts.get(occurrence.id) ?? emptyAttendanceCounts(),
      })),
  }));
}

async function listTeamEvents(c: Context<"/api/teams/:teamId/events">, db: Db, sessions: Sessions) {
  const identity = await authenticatedAdult(db, sessions, c.header("cookie"));
  if (identity === undefined) return c.json(unauthorized, 401);

  const scope = await requestTeamScope(db, c, c.param("teamId"));
  const team = await readableActiveTeam(db, scope, identity.person.id);
  if (team === undefined) return c.json(teamNotFound, 404);

  return c.json({ events: await loadTeamEvents(db, scope, identity.person.id) });
}

async function listSelectedSeasonEvents(
  c: Context<"/api/teams/:teamId/seasons/:seasonId/events">,
  db: Db,
  sessions: Sessions,
  clock: Clock,
) {
  const identity = await authenticatedAdult(db, sessions, c.header("cookie"));
  if (identity === undefined) return c.json(unauthorized, 401);

  const outcome = await createEventOperations({ db, clock }).listSeasonEvents(
    {
      accountId: identity.account.id,
      personId: identity.person.id,
      organizationId: await requestOrganizationId(db, c),
    },
    { teamId: c.param("teamId"), seasonId: c.param("seasonId") },
  );
  if (!outcome.ok) return c.json({ error: outcome.body.error }, outcome.status);
  return c.json(outcome.value);
}

export function registerEventRoutes(
  app: Lesto,
  db: Db,
  sessions: Sessions,
  clock: Clock = Date.now,
) {
  return app
    .post("/api/teams/:teamId/seasons/:seasonId/events", (c) =>
      createSeries(c, db, sessions, clock),
    )
    .get("/api/teams/:teamId/seasons/:seasonId/events", (c) =>
      listSelectedSeasonEvents(c, db, sessions, clock),
    )
    .post("/api/teams/:teamId/events/:seriesId/update", (c) => updateSeries(c, db, sessions, clock))
    .post("/api/teams/:teamId/occurrences/:occurrenceId/cancel", (c) =>
      cancelOccurrence(c, db, sessions, clock),
    )
    .get("/api/teams/:teamId/events", (c) => listTeamEvents(c, db, sessions));
}
