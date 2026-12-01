import { createTableSql, defineTable, dropTableSql, eq, rawChanges, text } from "@lesto/db";
import type { BatchQuery, Db } from "@lesto/db";
import type { MigrationEntry } from "@lesto/migrate";
import {
  checkPassedEventSchema,
  rate,
  rulesV0,
  SKILL_EVENTS_CONTRACT,
  skillEventSchema,
  taxonomyV0,
} from "@snackday/skill-engine";
import type { Card, RulesetId, SkillEvent } from "@snackday/skill-engine";

import { participants } from "../lib/server/roster";
import { taxonomySkillForReelSkill } from "./reel-skill-map";

export const skillEvents = defineTable("skill_events", {
  id: text("id").primaryKey(),
  participantId: text("participant_id")
    .notNull()
    .references(() => participants.id),
  event: text("event").notNull(),
  occurredAt: text("occurred_at").notNull(),
  createdAt: text("created_at").notNull(),
});

export const createSkillEvents: MigrationEntry = {
  version: "016_create_skill_events",
  migration: {
    up: async (schema) => {
      await schema.execute(createTableSql(skillEvents, schema.dialect));
      await schema.execute(
        "CREATE INDEX skill_events_participant_id_idx ON skill_events (participant_id)",
      );
    },
    down: async (schema) => {
      await schema.execute(dropTableSql(skillEvents));
    },
  },
};

export function playerIdFor(participantId: string): string {
  return `plr_${participantId.replaceAll(/[^A-Za-z0-9]/gu, "")}`;
}

export function localDateIn(instantMs: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(instantMs));
}

export async function checkPassedEventId(
  participantId: string,
  sourceId: string,
  quizId: string,
): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`check_passed\n${participantId}\n${sourceId}\n${quizId}`),
  );
  const hex = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `evt_${hex.slice(0, 32)}`;
}

export interface PassedCheck {
  readonly participantId: string;
  readonly seriesId: string;
  readonly episodeSlug: string;
  readonly quizId: string;
  readonly reelSkill: string | undefined;
  readonly occurredAtMs: number;
  readonly timeZone: string;
}

const insertCheckPassedSql = `INSERT INTO skill_events (id, participant_id, event, occurred_at, created_at)
VALUES (?, ?, ?, ?, ?)
ON CONFLICT (id) DO NOTHING`;

/**
 * The batch statement that stores one check_passed event for a correct
 * answer, or undefined when the Reel skill is unmapped or the event is
 * invalid. Its id is derived from the check, so a repeat is a no-op.
 */
export async function checkPassedInsert(
  check: PassedCheck,
): Promise<BatchQuery<{ changes: number }> | undefined> {
  const skill =
    check.reelSkill === undefined ? undefined : taxonomySkillForReelSkill(check.reelSkill);
  if (skill === undefined) {
    console.warn(
      JSON.stringify({
        level: "warn",
        event: "skills.reel_skill_unmapped",
        reelSkill: check.reelSkill ?? null,
        source: `${check.seriesId}/${check.episodeSlug}`,
        itemId: check.quizId,
      }),
    );
    return undefined;
  }
  const sourceId = `${check.seriesId}/${check.episodeSlug}`;
  const occurredAt = new Date(check.occurredAtMs).toISOString();
  const parsed = checkPassedEventSchema.safeParse({
    contract: SKILL_EVENTS_CONTRACT,
    id: await checkPassedEventId(check.participantId, sourceId, check.quizId),
    playerId: playerIdFor(check.participantId),
    occurredAt,
    localDate: localDateIn(check.occurredAtMs, check.timeZone),
    app: "snackday",
    type: "check_passed",
    skill,
    source: { kind: "reel-episode", id: sourceId, itemId: check.quizId },
  });
  if (!parsed.success) {
    console.warn(
      JSON.stringify({
        level: "warn",
        event: "skills.event_invalid",
        source: sourceId,
        itemId: check.quizId,
      }),
    );
    return undefined;
  }
  const event = parsed.data;
  return rawChanges(insertCheckPassedSql, [
    event.id,
    check.participantId,
    JSON.stringify(event),
    occurredAt,
    occurredAt,
  ]);
}

const CHECK_PASSED_ID_PATTERN = /^evt_[0-9a-f]{32}$/u;

export function isCheckPassedShapedId(id: string): boolean {
  return CHECK_PASSED_ID_PATTERN.test(id);
}

export interface FreshSkillEvent {
  readonly index: number;
  readonly event: SkillEvent;
}

export type SkillEventPlan =
  | { readonly ok: true; readonly fresh: readonly FreshSkillEvent[]; readonly duplicates: number }
  | { readonly ok: false; readonly conflictIndex: number };

async function claimsAnotherCheckPassedId(
  participantId: string,
  event: SkillEvent,
): Promise<boolean> {
  if (!isCheckPassedShapedId(event.id)) return false;
  if (event.type !== "check_passed" || event.source.itemId === undefined) return true;
  return (
    event.id !== (await checkPassedEventId(participantId, event.source.id, event.source.itemId))
  );
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

async function isIdempotentReplay(
  tx: Db,
  participantId: string,
  event: SkillEvent,
): Promise<boolean | undefined> {
  const existing = await tx.select().from(skillEvents).where(eq(skillEvents.id, event.id)).get();
  if (existing === undefined) return undefined;
  return (
    existing.participantId === participantId &&
    canonicalJson(JSON.parse(existing.event)) === canonicalJson(event)
  );
}

/**
 * Sort `events` into the ones to insert and the identical replays of stored
 * ones, or name the first event whose id is taken by a different event or is
 * reserved for another check_passed.
 */
export async function planSkillEvents(
  db: Db,
  participantId: string,
  events: readonly SkillEvent[],
): Promise<SkillEventPlan> {
  const fresh: FreshSkillEvent[] = [];
  for (const [index, event] of events.entries()) {
    if (await claimsAnotherCheckPassedId(participantId, event)) {
      return { ok: false, conflictIndex: index };
    }
    const replay = await isIdempotentReplay(db, participantId, event);
    if (replay === false) return { ok: false, conflictIndex: index };
    if (replay === undefined) fresh.push({ index, event });
  }
  return { ok: true, fresh, duplicates: events.length - fresh.length };
}

export const D1_MAX_BOUND_PARAMETERS = 100;
const SKILL_EVENT_PARAMETER_BUDGET = D1_MAX_BOUND_PARAMETERS - 1;
const SKILL_EVENT_INSERT_COLUMNS = ["id", "participant_id", "event", "occurred_at", "created_at"];
export const SKILL_EVENT_ROWS_PER_STATEMENT = Math.floor(
  SKILL_EVENT_PARAMETER_BUDGET / SKILL_EVENT_INSERT_COLUMNS.length,
);

/** The primary key a racing insert of the same event id trips. */
export const SKILL_EVENTS_PRIMARY_KEY = { table: "skill_events", index: "skill_events_pkey" };

function chunked<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    chunks.push(items.slice(start, start + size));
  }
  return chunks;
}

/**
 * Plain INSERTs for `fresh`, several rows per statement and each statement
 * under D1's bound parameter limit. No ON CONFLICT: an id another write took
 * after the plan fails the whole batch on the primary key.
 */
export function skillEventInserts(
  participantId: string,
  fresh: readonly FreshSkillEvent[],
  recordedAtMs: number,
): BatchQuery<{ changes: number }>[] {
  const recordedAt = new Date(recordedAtMs).toISOString();
  const rowPlaceholders = `(${SKILL_EVENT_INSERT_COLUMNS.map(() => "?").join(", ")})`;
  return chunked(fresh, SKILL_EVENT_ROWS_PER_STATEMENT).map((rows) =>
    rawChanges(
      `INSERT INTO skill_events (${SKILL_EVENT_INSERT_COLUMNS.join(", ")}) VALUES ${rows
        .map(() => rowPlaceholders)
        .join(", ")}`,
      rows.flatMap(({ event }) => [
        event.id,
        participantId,
        JSON.stringify(event),
        event.occurredAt,
        recordedAt,
      ]),
    ),
  );
}

/** The index of the first of `fresh` whose id is now stored, after its insert lost a race. */
export async function firstTakenIndex(
  db: Db,
  fresh: readonly FreshSkillEvent[],
): Promise<number | undefined> {
  for (const { index, event } of fresh) {
    const stored = await db.select().from(skillEvents).where(eq(skillEvents.id, event.id)).get();
    if (stored !== undefined) return index;
  }
  return undefined;
}

export async function participantSkillEvents(tx: Db, participantId: string): Promise<SkillEvent[]> {
  const rows = await tx
    .select()
    .from(skillEvents)
    .where(eq(skillEvents.participantId, participantId))
    .all();
  return rows
    .map((row) => skillEventSchema.parse(JSON.parse(row.event)))
    .toSorted((left, right) => left.id.localeCompare(right.id));
}

export const PLAYER_CARD_RULESET: RulesetId = "little-league";

export function rateParticipant(events: readonly SkillEvent[]): Card {
  return rate(events, taxonomyV0, rulesV0, { ruleset: PLAYER_CARD_RULESET });
}
