import { answerFor, episodeDone, episodeKey, episodeStates } from "./lesson-answers";
import type {
  EpisodeState,
  LessonAnswerPlayer,
  LessonAnswerPrompt,
  LessonAnswerResult,
  LessonEpisode,
} from "./lesson-answers";

export type { LessonAnswerPlayer, LessonAnswerResult } from "./lesson-answers";

export interface LessonCaptionTrack {
  readonly lang: string;
  readonly label: string;
  readonly src: string;
}

export interface LessonTranscriptLine {
  readonly who: string;
  readonly text: string;
}

export interface LessonPlayerEntry extends LessonEpisode {
  readonly number: number;
  readonly title: string;
  readonly posterUrl: string;
  readonly durationSeconds: number;
  readonly videoPath?: string;
  readonly captions: readonly LessonCaptionTrack[];
  readonly transcript: readonly LessonTranscriptLine[];
  readonly skills: readonly string[];
  readonly quiz: readonly LessonAnswerPrompt[];
  readonly completedParticipants?: number;
}

export type LessonExperienceProps = {
  readonly teamId: string;
  readonly seriesTitle: string;
  readonly lessons: readonly LessonPlayerEntry[];
  readonly players: readonly LessonAnswerPlayer[];
  readonly answers: readonly LessonAnswerResult[];
  readonly startKey?: string;
};

/** A node on the path: the three answer states, or `watch` for an adult who answers for no child. */
export type NodeState = EpisodeState | "watch";

export function nodeStates(
  lessons: readonly LessonPlayerEntry[],
  answers: readonly LessonAnswerResult[],
  participantId: string | undefined,
): NodeState[] {
  return participantId === undefined
    ? lessons.map(() => "watch")
    : episodeStates(lessons, answers, participantId);
}

export const NODE_LABELS: Readonly<Record<NodeState, string>> = {
  done: "Done",
  next: "Up next",
  locked: "Locked",
  watch: "Watch",
};

const LANE_PATTERN = [0, 1, 2, 1, 0, -1, -2, -1] as const;

export type Lane = (typeof LANE_PATTERN)[number];

export function laneOf(index: number): Lane {
  return LANE_PATTERN[index % LANE_PATTERN.length] ?? 0;
}

export function isOpenNode(state: NodeState): boolean {
  return state !== "locked";
}

export function firstOpenQuestion(
  lesson: LessonPlayerEntry,
  answers: readonly LessonAnswerResult[],
  participantId: string | undefined,
): number {
  const open = lesson.quiz.findIndex(
    (item) => answerFor(answers, participantId, lesson, item.id)?.outcome !== "correct",
  );
  return open === -1 ? 0 : open;
}

export function completedCount(
  lessons: readonly LessonPlayerEntry[],
  answers: readonly LessonAnswerResult[],
  participantId: string | undefined,
): number {
  return lessons.filter((lesson) => episodeDone(lesson, answers, participantId)).length;
}

export function findLesson(
  lessons: readonly LessonPlayerEntry[],
  key: string | undefined,
): LessonPlayerEntry | undefined {
  return lessons.find((lesson) => episodeKey(lesson) === key);
}

export type PlayerStep = "watch" | "quiz" | "done";

export interface PlayerView {
  readonly key: string;
  readonly step: PlayerStep;
  readonly question: number;
  readonly selected?: number;
  readonly result?: LessonAnswerResult;
  readonly missed: readonly string[];
}

/** Steps of the lesson progress bar: the video, then one per question. */
export function progressSteps(lesson: LessonPlayerEntry): number {
  return lesson.quiz.length + 1;
}

export function progressValue(lesson: LessonPlayerEntry, view: PlayerView): number {
  if (view.step === "watch") return 0;
  if (view.step === "done") return progressSteps(lesson);
  const answeredHere = view.result?.outcome === "correct" ? 1 : 0;
  return 1 + view.question + answeredHere;
}

export function firstTryPercent(lesson: LessonPlayerEntry, missed: readonly string[]): number {
  const total = lesson.quiz.length;
  const right = lesson.quiz.filter((item) => !missed.includes(item.id)).length;
  return total === 0 ? 100 : Math.round((right / total) * 100);
}

export function formatClock(seconds: number): string {
  const total = Math.round(seconds);
  const minutes = Math.floor(total / 60);
  const remainder = String(total % 60).padStart(2, "0");
  return `${minutes}:${remainder}`;
}
