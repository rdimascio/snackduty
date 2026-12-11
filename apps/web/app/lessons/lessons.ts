import {
  and,
  createTableSql,
  defineTable,
  dropTableSql,
  eq,
  inList,
  integer,
  rawChanges,
  text,
} from "@lesto/db";
import type { Db, InferRow } from "@lesto/db";
import type { MigrationEntry } from "@lesto/migrate";
import type { Context, Lesto } from "@lesto/web";
import {
  evaluatePolicy,
  isSameEpisode,
  lessonAnswerInputSchema,
  lessonAnswerRecordSchema,
  lessonCompleted,
  lessonOutcomeFor,
  lessonOutcomeSchema,
  lessonPath,
  publicLesson,
  resolveLessonAgeBand,
} from "@snackday/domain";
import type {
  Lesson,
  LessonAnswerInput,
  LessonAnswerRecord,
  LessonOutcome,
  LessonQuizItem,
  PublicLesson,
} from "@snackday/domain";

import type { Clock, SessionService as Sessions } from "../lib/server/application-contracts";
import {
  authorizationContext,
  authorizeTeamOperation,
  proofGuard,
  rowUnchanged,
  runGuardedBatch,
} from "../lib/server/authorization";
import type { EvidenceProof, SqlGuard } from "../lib/server/authorization";
import { readInChunks } from "../lib/server/chunked-read";
import { isValidTimeZone } from "../lib/server/event-time";
import { EVIDENCE_CHANGED, guardedOrChanged, retryGuardedWrite } from "../lib/server/guarded-retry";
import { authenticatedAdult, people } from "../lib/server/identity";
import type { AdultIdentity } from "../lib/server/identity";
import { guardianRelationships, memberships, participants } from "../lib/server/roster";
import { requestTeamScope, seasonLessonAgeBand, seasons, teamAccess } from "../lib/server/teams";
import type { TeamScope } from "../lib/server/teams";
import { isForeignKeyViolation } from "../lib/server/unique-violation";
import { checkPassedInsert } from "../skills/skill-events";
import type { LessonCatalog } from "./catalog";
import type { MediaFetch } from "./lesson-media";

export interface LessonProgressAnswer extends LessonAnswerRecord {
  readonly feedback: string;
}

export interface LessonProgress {
  readonly participantId: string;
  readonly answers: readonly LessonProgressAnswer[];
}

export type PathLesson = PublicLesson & { readonly completedParticipants?: number };

export interface LessonCardData {
  readonly teamId: string;
  readonly lessons: readonly PathLesson[];
  readonly progress: readonly LessonProgress[];
}

export const lessonAnswers = defineTable("lesson_answers", {
  id: text("id").primaryKey(),
  participantId: text("participant_id")
    .notNull()
    .references(() => participants.id),
  seriesId: text("series_id").notNull(),
  episodeSlug: text("episode_slug").notNull(),
  quizId: text("quiz_id").notNull(),
  answerIndex: integer("answer_index").notNull(),
  outcome: text("outcome").notNull(),
  recordedByPersonId: text("recorded_by_person_id")
    .notNull()
    .references(() => people.id),
  answeredAt: text("answered_at").notNull(),
  createdAt: text("created_at").notNull(),
});

export const createLessonAnswers: MigrationEntry = {
  version: "014_create_lesson_answers",
  migration: {
    up: async (schema) => {
      await schema.execute(createTableSql(lessonAnswers, schema.dialect));
      await schema.execute(
        "CREATE UNIQUE INDEX lesson_answers_progress_key_idx ON lesson_answers (participant_id, series_id, episode_slug, quiz_id)",
      );
      await schema.execute(
        "CREATE INDEX lesson_answers_episode_idx ON lesson_answers (series_id, episode_slug)",
      );
    },
    down: async (schema) => {
      await schema.execute(dropTableSql(lessonAnswers));
    },
  },
};

export interface LessonServices {
  readonly db: Db;
  readonly clock: Clock;
  readonly catalog: LessonCatalog;
}

export interface LessonOptions {
  readonly enabled: boolean;
  readonly catalog: LessonCatalog;
  /** The upstream fetch behind the same-origin media routes; unset, the global `fetch`. */
  readonly mediaFetch?: MediaFetch;
}

const lessonServicesKey = "snackday.lessons";

export function bindLessonServices(context: Context, services: LessonServices): void {
  context.set(lessonServicesKey, services);
}

export function lessonServicesFrom(context: Context): LessonServices | undefined {
  return context.get<LessonServices>(lessonServicesKey);
}

export function lessonServices(
  db: Db,
  clock: Clock,
  options: Pick<LessonOptions, "catalog">,
): LessonServices {
  return { db, clock, catalog: options.catalog };
}

const ACTIVE_SEASON = "active";

type SeasonRow = InferRow<typeof seasons>;

/** The team's active seasons, the current one first. */
async function activeSeasons(tx: Db, teamId: string): Promise<SeasonRow[]> {
  const rows = await tx
    .select()
    .from(seasons)
    .where(and(eq(seasons.teamId, teamId), eq(seasons.status, ACTIVE_SEASON)))
    .all();
  return rows.toSorted(
    (left, right) =>
      left.startDate.localeCompare(right.startDate) || left.id.localeCompare(right.id),
  );
}

export async function currentSeason(tx: Db, teamId: string) {
  const [current] = await activeSeasons(tx, teamId);
  return current;
}

export function seasonTimeZone(season: { readonly timeZone: string } | undefined): string {
  return season !== undefined && isValidTimeZone(season.timeZone) ? season.timeZone : "UTC";
}

interface TeamLessonPath {
  readonly path: readonly Lesson[];
  readonly timeZone: string;
  readonly activeSeasons: readonly SeasonRow[];
}

async function teamLessonPath(
  lessons: readonly Lesson[],
  tx: Db,
  teamId: string,
): Promise<TeamLessonPath | undefined> {
  const active = await activeSeasons(tx, teamId);
  const [season] = active;
  const path = lessonPath(
    lessons,
    resolveLessonAgeBand(season === undefined ? undefined : seasonLessonAgeBand(season)),
  );
  return path.length === 0
    ? undefined
    : { path, timeZone: seasonTimeZone(season), activeSeasons: active };
}

/** No active season of the team outside `ids`. */
function noOtherActiveSeason(teamId: string, ids: readonly string[]): SqlGuard {
  const outsideIds =
    ids.length === 0 ? "" : ` AND seasons.id NOT IN (${ids.map(() => "?").join(", ")})`;
  return {
    sql: `NOT EXISTS (SELECT 1 FROM seasons WHERE seasons.team_id = ? AND seasons.status = ?${outsideIds})`,
    params: [teamId, ACTIVE_SEASON, ...ids],
  };
}

/**
 * Holds while the team's active seasons are exactly the rows the lesson path was
 * built from, with the same start dates, and the current one keeps its band
 * and time zone. It compares no ids by order, so it agrees with the JS sort
 * on every database collation.
 */
function currentSeasonUnchanged(teamId: string, active: readonly SeasonRow[]): EvidenceProof {
  const [current] = active;
  return [
    noOtherActiveSeason(
      teamId,
      active.map((season) => season.id),
    ),
    ...active.map((season) =>
      rowUnchanged("seasons", {
        id: season.id,
        team_id: season.teamId,
        status: season.status,
        start_date: season.startDate,
        ...(season === current
          ? { time_zone: season.timeZone, lesson_age_band: season.lessonAgeBand }
          : {}),
      }),
    ),
  ];
}

async function rosteredSeasonIds(tx: Db, teamId: string, participantId: string) {
  const participant = await tx
    .select()
    .from(participants)
    .where(and(eq(participants.id, participantId), eq(participants.status, "active")))
    .get();
  if (participant === undefined) return [];
  const rows = await tx
    .select()
    .from(memberships)
    .where(
      and(
        eq(memberships.teamId, teamId),
        eq(memberships.memberParticipantId, participant.id),
        eq(memberships.memberKind, "participant"),
        eq(memberships.status, "active"),
      ),
    )
    .all();
  return [...new Set(rows.map((row) => row.seasonId))];
}

export async function isManagingGuardian(tx: Db, personId: string, participantId: string) {
  const rows = await tx
    .select()
    .from(guardianRelationships)
    .where(
      and(
        eq(guardianRelationships.guardianPersonId, personId),
        eq(guardianRelationships.participantId, participantId),
        eq(guardianRelationships.status, "active"),
      ),
    )
    .all();
  return rows.some((row) =>
    (JSON.parse(row.permissions) as string[]).includes("participant.manage"),
  );
}

const PARTICIPANT_MANAGE = "participant.manage";

/**
 * The evidence proof behind a guardian's `participant.manage` on this child:
 * the guardian edges, the child, the roster row and season, and the actor's
 * team evidence. The guardian check and the policy read one snapshot, so the
 * proof pins the edge that made the actor a managing guardian. Undefined when
 * the actor is not a managing guardian allowed to manage the child here.
 */
export async function participantManageProof(
  db: Db,
  personId: string,
  scope: TeamScope,
  participantId: string,
): Promise<EvidenceProof | undefined> {
  const { teamId, organizationId } = scope;
  for (const seasonId of await rosteredSeasonIds(db, teamId, participantId)) {
    const evidence = await authorizationContext(db, personId, {
      teamId,
      seasonId,
      participantId,
      organizationId,
    });
    if (evidence === undefined) continue;
    const managingGuardian = evidence.context.guardianRelationships.some((edge) =>
      edge.permissions.includes(PARTICIPANT_MANAGE),
    );
    if (
      managingGuardian &&
      evaluatePolicy(evidence.actor, PARTICIPANT_MANAGE, evidence.context).allowed
    ) {
      return evidence.proof;
    }
  }
  return undefined;
}

export async function mayManageParticipant(
  tx: Db,
  personId: string,
  scope: TeamScope,
  participantId: string,
): Promise<boolean> {
  return (await participantManageProof(tx, personId, scope, participantId)) !== undefined;
}

export const COACH_CARD_READ_PERMISSION = "roster.manage";

async function coachesRosteredParticipant(
  tx: Db,
  personId: string,
  scope: TeamScope,
  participantId: string,
): Promise<boolean> {
  const { teamId, organizationId } = scope;
  for (const seasonId of await rosteredSeasonIds(tx, teamId, participantId)) {
    if (
      await authorizeTeamOperation(tx, personId, COACH_CARD_READ_PERMISSION, {
        teamId,
        seasonId,
        participantId,
        organizationId,
      })
    ) {
      return true;
    }
  }
  return false;
}

export async function mayReadParticipantCard(
  tx: Db,
  personId: string,
  scope: TeamScope,
  participantId: string,
): Promise<boolean> {
  return (
    (await mayManageParticipant(tx, personId, scope, participantId)) ||
    (await coachesRosteredParticipant(tx, personId, scope, participantId))
  );
}

export async function teamParticipantIds(tx: Db, teamId: string): Promise<string[]> {
  const rows = await tx
    .select()
    .from(memberships)
    .where(
      and(
        eq(memberships.teamId, teamId),
        eq(memberships.memberKind, "participant"),
        eq(memberships.status, "active"),
      ),
    )
    .all();
  const ids = [
    ...new Set(
      rows.flatMap((row) => (row.memberParticipantId === null ? [] : [row.memberParticipantId])),
    ),
  ];
  const active = await readInChunks(ids, (chunk) =>
    tx
      .select()
      .from(participants)
      .where(and(inList(participants.id, [...chunk]), eq(participants.status, "active")))
      .all(),
  );
  return active.map((row) => row.id).sort();
}

type LessonAnswerRow = InferRow<typeof lessonAnswers>;

function projectAnswer(row: LessonAnswerRow): LessonAnswerRecord {
  return lessonAnswerRecordSchema.parse({
    participantId: row.participantId,
    seriesId: row.seriesId,
    episodeSlug: row.episodeSlug,
    quizId: row.quizId,
    answer: row.answerIndex,
    outcome: lessonOutcomeSchema.parse(row.outcome),
    answeredAt: row.answeredAt,
  });
}

async function pathAnswers(
  tx: Db,
  path: readonly Lesson[],
  participantIds: readonly string[],
): Promise<LessonAnswerRecord[]> {
  const rows = await readInChunks(participantIds, (chunk) =>
    tx
      .select()
      .from(lessonAnswers)
      .where(inList(lessonAnswers.participantId, [...chunk]))
      .all(),
  );
  return rows
    .filter((row) => path.some((lesson) => isSameEpisode(lesson, row)))
    .map(projectAnswer)
    .toSorted(
      (left, right) =>
        left.participantId.localeCompare(right.participantId) ||
        left.seriesId.localeCompare(right.seriesId) ||
        left.episodeSlug.localeCompare(right.episodeSlug) ||
        left.quizId.localeCompare(right.quizId),
    );
}

export function countCompletedParticipants(
  lesson: Lesson,
  answers: readonly LessonAnswerRecord[],
): number {
  const byParticipant = new Map<string, LessonAnswerRecord[]>();
  for (const answer of answers) {
    byParticipant.set(answer.participantId, [
      ...(byParticipant.get(answer.participantId) ?? []),
      answer,
    ]);
  }
  return [...byParticipant.values()].filter((entries) => lessonCompleted(lesson, entries)).length;
}

function feedbackFor(item: LessonQuizItem, outcome: LessonOutcome): string {
  return outcome === "correct" ? item.feedback.correct : item.feedback.wrong;
}

function withFeedback(path: readonly Lesson[], answer: LessonAnswerRecord): LessonProgressAnswer[] {
  const lesson = path.find((candidate) => isSameEpisode(candidate, answer));
  const item = lesson?.quiz.find((candidate) => candidate.id === answer.quizId);
  return item === undefined ? [] : [{ ...answer, feedback: feedbackFor(item, answer.outcome) }];
}

export interface TeamLessonView {
  readonly lessons: readonly PathLesson[];
  readonly progress: readonly LessonProgress[];
}

export type LessonResult<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly status: 400 | 401 | 404;
      readonly error: string;
    };

/**
 * The episode of the team's lesson path the actor may read, by the same team
 * access and path rule as the lesson card; undefined when either refuses.
 */
export async function teamPathLesson(
  services: LessonServices,
  personId: string,
  scope: TeamScope,
  episode: Pick<Lesson, "seriesId" | "slug">,
): Promise<Lesson | undefined> {
  const lessons = await services.catalog.load();
  const access = await teamAccess(services.db, scope, personId);
  if (access === undefined) return undefined;
  const team = await teamLessonPath(lessons, services.db, access.team.id);
  return team?.path.find(
    (lesson) => lesson.seriesId === episode.seriesId && lesson.slug === episode.slug,
  );
}

const unauthenticated = { ok: false, status: 401, error: "authentication required" } as const;
const teamNotFound = { ok: false, status: 404, error: "team not found" } as const;
const lessonNotFound = { ok: false, status: 404, error: "lesson not found" } as const;

export async function readTeamLesson(
  services: LessonServices,
  personId: string,
  scope: TeamScope,
): Promise<LessonResult<TeamLessonView>> {
  const lessons = await services.catalog.load();
  const { db } = services;
  const access = await teamAccess(db, scope, personId);
  if (access === undefined) return teamNotFound;
  const team = await teamLessonPath(lessons, db, access.team.id);
  if (team === undefined) return lessonNotFound;
  const { path } = team;

  const roster = await teamParticipantIds(db, access.team.id);
  const answers = await pathAnswers(db, path, roster);
  const progress = [];
  for (const participantId of roster) {
    if (await mayManageParticipant(db, personId, scope, participantId)) {
      progress.push({
        participantId,
        answers: answers
          .filter((answer) => answer.participantId === participantId)
          .flatMap((answer) => withFeedback(path, answer)),
      });
    }
  }
  return {
    ok: true,
    value: {
      lessons: path.map((lesson) => ({
        ...publicLesson(lesson),
        ...(access.capabilities.manage
          ? {
              completedParticipants: countCompletedParticipants(
                lesson,
                answers.filter((answer) => isSameEpisode(lesson, answer)),
              ),
            }
          : {}),
      })),
      progress,
    },
  };
}

const upsertLessonAnswerSql = `INSERT INTO lesson_answers (id, participant_id, series_id, episode_slug, quiz_id, answer_index, outcome, recorded_by_person_id, answered_at, created_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (participant_id, series_id, episode_slug, quiz_id) DO UPDATE SET
  answer_index = excluded.answer_index,
  outcome = excluded.outcome,
  recorded_by_person_id = excluded.recorded_by_person_id,
  answered_at = excluded.answered_at
WHERE NOT (lesson_answers.outcome = 'correct' AND excluded.outcome = 'try_again')`;

type RecordedLessonAnswer = { answer: LessonAnswerRecord; feedback: string };

/** The answer's writes run before the guard, so a child erased in between fails a foreign key first. */
const childErased = (error: unknown) =>
  isForeignKeyViolation(error, ["lesson_answers", "skill_events"]);

async function recordLessonAnswerOnce(
  services: LessonServices,
  lessons: readonly Lesson[],
  personId: string,
  scope: TeamScope,
  input: LessonAnswerInput,
): Promise<LessonResult<RecordedLessonAnswer> | typeof EVIDENCE_CHANGED> {
  const { db } = services;
  const access = await teamAccess(db, scope, personId);
  if (access === undefined) return teamNotFound;
  const team = await teamLessonPath(lessons, db, access.team.id);
  const lesson = team?.path.find((candidate) => isSameEpisode(candidate, input));
  if (team === undefined || lesson === undefined) return lessonNotFound;
  const { timeZone, activeSeasons: seasonsRead } = team;
  const item = lesson.quiz.find((candidate) => candidate.id === input.quizId);
  if (item === undefined) return { ok: false, status: 404, error: "quiz item not found" };
  if (input.answer >= item.choices.length) {
    return { ok: false, status: 400, error: "answer is out of range" };
  }
  const participantProof = await participantManageProof(db, personId, scope, input.participantId);
  if (participantProof === undefined) {
    return { ok: false, status: 404, error: "participant not found" };
  }

  const outcome = lessonOutcomeFor(item, input.answer);
  const nowMs = services.clock();
  const now = new Date(nowMs).toISOString();
  const answerKey = and(
    eq(lessonAnswers.participantId, input.participantId),
    eq(lessonAnswers.seriesId, lesson.seriesId),
    eq(lessonAnswers.episodeSlug, lesson.slug),
    eq(lessonAnswers.quizId, item.id),
  );
  const previous = await db.select().from(lessonAnswers).where(answerKey).get();
  const firstCorrect = outcome === "correct" && previous?.outcome !== "correct";
  const checkPassed = firstCorrect
    ? await checkPassedInsert({
        participantId: input.participantId,
        seriesId: lesson.seriesId,
        episodeSlug: lesson.slug,
        quizId: item.id,
        reelSkill: services.catalog.reelSkill(lesson, item.id),
        occurredAtMs: nowMs,
        timeZone,
      })
    : undefined;

  let stored: LessonAnswerRow | undefined;
  const changed = await guardedOrChanged(async () => {
    const [, rows] = await runGuardedBatch(
      db,
      proofGuard(
        access.proof,
        participantProof,
        currentSeasonUnchanged(access.team.id, seasonsRead),
      ),
      [
        rawChanges(upsertLessonAnswerSql, [
          `lesson_answer_${crypto.randomUUID()}`,
          input.participantId,
          lesson.seriesId,
          lesson.slug,
          item.id,
          input.answer,
          outcome,
          personId,
          now,
          now,
        ]),
        db.select().from(lessonAnswers).where(answerKey),
        ...(checkPassed === undefined ? [] : [checkPassed]),
      ],
    );
    [stored] = rows;
  }, childErased);
  if (changed !== undefined) return changed;
  if (stored === undefined) throw new Error("Lesson answer disappeared during write.");
  const answer = projectAnswer(stored);
  return { ok: true, value: { answer, feedback: feedbackFor(item, answer.outcome) } };
}

/**
 * Record one answer on a guarded batch, for the episode the input names in
 * the team's lesson path. When the evidence or the current season changes before the batch, authenticate again and retry once on
 * fresh reads; a second change answers the team 404.
 */
export async function recordLessonAnswer(
  services: LessonServices,
  identity: AdultIdentity,
  reauthenticate: () => Promise<AdultIdentity | undefined>,
  scope: TeamScope,
  input: LessonAnswerInput,
): Promise<LessonResult<RecordedLessonAnswer>> {
  const lessons = await services.catalog.load();
  const result = await retryGuardedWrite(identity, reauthenticate, (actor) =>
    recordLessonAnswerOnce(services, lessons, actor.person.id, scope, input),
  );
  if (result.done) return result.value;
  return result.kind === "unauthenticated" ? unauthenticated : teamNotFound;
}

const unauthorized = { error: "authentication required" } as const;

async function readCurrentLesson(
  c: Context<"/api/teams/:teamId/lessons/current">,
  services: LessonServices,
  sessions: Sessions,
) {
  const identity = await authenticatedAdult(services.db, sessions, c.header("cookie"));
  if (identity === undefined) return c.json(unauthorized, 401);
  const outcome = await readTeamLesson(
    services,
    identity.person.id,
    await requestTeamScope(services.db, c, c.param("teamId")),
  );
  return outcome.ok ? c.json(outcome.value) : c.json({ error: outcome.error }, outcome.status);
}

async function answerCurrentLesson(
  c: Context<"/api/teams/:teamId/lessons/current/answers">,
  services: LessonServices,
  sessions: Sessions,
) {
  const identity = await authenticatedAdult(services.db, sessions, c.header("cookie"));
  if (identity === undefined) return c.json(unauthorized, 401);
  const input = c.valid(lessonAnswerInputSchema);
  const outcome = await recordLessonAnswer(
    services,
    identity,
    () => authenticatedAdult(services.db, sessions, c.header("cookie")),
    await requestTeamScope(services.db, c, c.param("teamId")),
    input,
  );
  return outcome.ok ? c.json(outcome.value) : c.json({ error: outcome.error }, outcome.status);
}

export async function loadLessonCard(
  services: LessonServices,
  personId: string,
  scope: TeamScope,
): Promise<LessonCardData | undefined> {
  const { teamId } = scope;
  try {
    const outcome = await readTeamLesson(services, personId, scope);
    if (!outcome.ok) return undefined;
    const { lessons, progress } = outcome.value;
    return { teamId, lessons, progress };
  } catch {
    console.warn(JSON.stringify({ level: "warn", event: "lessons.card_unavailable" }));
    return undefined;
  }
}

export function registerLessonRoutes(app: Lesto, sessions: Sessions, services: LessonServices) {
  return app
    .use((c, next) => {
      bindLessonServices(c, services);
      return next();
    })
    .get("/api/teams/:teamId/lessons/current", (c) => readCurrentLesson(c, services, sessions))
    .post("/api/teams/:teamId/lessons/current/answers", (c) =>
      answerCurrentLesson(c, services, sessions),
    );
}
