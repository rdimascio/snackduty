import type { ReactNode } from "react";
import { useState } from "react";

import { Check, Lock, PartyPopper, Play, RotateCcw, Trophy, X } from "lucide-react";

import { lessonPosterPath } from "./lesson-media-paths";
import { Avatar } from "../components/ui/avatar";
import {
  buttonClass,
  fieldClass,
  labelClass,
  noticeClass,
  pillClass,
} from "../components/ui/styles";
import type { PillTone } from "../components/ui/styles";
import { cn } from "../lib/utils";
import { refreshPlayerCard } from "../skills/player-card-updates";

export interface LessonAnswerPlayer {
  readonly participantId: string;
  readonly label: string;
}

export interface LessonAnswerPrompt {
  readonly id: string;
  readonly prompt: string;
  readonly choices: readonly string[];
}

export interface LessonEpisode {
  readonly seriesId: string;
  readonly slug: string;
}

export interface QuizEpisode extends LessonEpisode {
  readonly quiz: readonly Pick<LessonAnswerPrompt, "id">[];
}

export const LESSONS_HREF = "/app/lessons";

export interface LessonPathEntry extends LessonEpisode {
  readonly number: number;
  readonly title: string;
  readonly pageUrl: string;
  readonly posterUrl: string;
  readonly durationSeconds: number;
  readonly quiz: readonly LessonAnswerPrompt[];
}

export interface LessonAnswerResult {
  readonly participantId: string;
  readonly seriesId: string;
  readonly episodeSlug: string;
  readonly quizId: string;
  readonly answer: number;
  readonly outcome: "correct" | "try_again";
  readonly feedback: string;
}

export type LessonAnswersProps = {
  readonly teamId: string;
  readonly lessons: readonly LessonPathEntry[];
  readonly players: readonly LessonAnswerPlayer[];
  readonly answers: readonly LessonAnswerResult[];
};

export type AnswerPoster = (url: string, body: unknown) => Promise<{ ok: boolean; json: unknown }>;

export type PlayerCardRefresher = (teamId: string, participantId: string) => Promise<unknown>;

export type EpisodeState = "done" | "next" | "locked";

interface AnswerResponse {
  readonly answer: Omit<LessonAnswerResult, "feedback">;
  readonly feedback: string;
}

export function formatLessonDuration(seconds: number): string {
  const total = Math.round(seconds);
  const minutes = Math.floor(total / 60);
  const remainder = total % 60;
  if (minutes === 0) return `${remainder} sec`;
  return remainder === 0 ? `${minutes} min` : `${minutes} min ${remainder} sec`;
}

async function postJson(url: string, body: unknown) {
  const response = await fetch(url, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { ok: response.ok, json: response.ok ? ((await response.json()) as unknown) : undefined };
}

export async function submitLessonAnswer(
  teamId: string,
  participantId: string,
  episode: LessonEpisode,
  quizId: string,
  answer: number,
  post: AnswerPoster = postJson,
): Promise<LessonAnswerResult | undefined> {
  const response = await post(`/api/teams/${encodeURIComponent(teamId)}/lessons/current/answers`, {
    participantId,
    seriesId: episode.seriesId,
    episodeSlug: episode.slug,
    quizId,
    answer,
  });
  if (!response.ok) return undefined;
  const { answer: stored, feedback } = response.json as AnswerResponse;
  return {
    participantId: stored.participantId,
    seriesId: stored.seriesId,
    episodeSlug: stored.episodeSlug,
    quizId: stored.quizId,
    answer: stored.answer,
    outcome: stored.outcome,
    feedback,
  };
}

function sameAnswerSlot(left: LessonAnswerResult, right: LessonAnswerResult): boolean {
  return (
    left.participantId === right.participantId &&
    left.seriesId === right.seriesId &&
    left.episodeSlug === right.episodeSlug &&
    left.quizId === right.quizId
  );
}

export function mergeLessonAnswer(
  answers: readonly LessonAnswerResult[],
  result: LessonAnswerResult,
): LessonAnswerResult[] {
  return [...answers.filter((entry) => !sameAnswerSlot(entry, result)), result];
}

export function answerFor(
  answers: readonly LessonAnswerResult[],
  participantId: string | undefined,
  episode: LessonEpisode,
  quizId: string,
): LessonAnswerResult | undefined {
  return answers.find(
    (entry) =>
      entry.participantId === participantId &&
      entry.seriesId === episode.seriesId &&
      entry.episodeSlug === episode.slug &&
      entry.quizId === quizId,
  );
}

export function episodeDone(
  lesson: QuizEpisode,
  answers: readonly LessonAnswerResult[],
  participantId: string | undefined,
): boolean {
  return lesson.quiz.every(
    (item) => answerFor(answers, participantId, lesson, item.id)?.outcome === "correct",
  );
}

export function episodeStates(
  lessons: readonly QuizEpisode[],
  answers: readonly LessonAnswerResult[],
  participantId: string | undefined,
): EpisodeState[] {
  const done = lessons.map((lesson) => episodeDone(lesson, answers, participantId));
  const next = done.indexOf(false);
  return done.map((isDone, index) => {
    if (isDone) return "done";
    return index === next ? "next" : "locked";
  });
}

export const episodeKey = (episode: LessonEpisode): string => `${episode.seriesId}/${episode.slug}`;

export function selectedEpisode<T extends QuizEpisode>(
  lessons: readonly T[],
  states: readonly EpisodeState[],
  chosenKey: string | undefined,
): T | undefined {
  const chosen = lessons.findIndex((lesson) => episodeKey(lesson) === chosenKey);
  if (chosen !== -1 && states[chosen] !== "locked") return lessons[chosen];
  const next = states.indexOf("next");
  return next === -1 ? lessons.at(-1) : lessons[next];
}

const STATE_LABELS: Record<EpisodeState, string> = {
  done: "Done",
  next: "Up next",
  locked: "Locked",
};

const STATE_PILL_TONES: Record<EpisodeState, PillTone> = {
  done: "green",
  next: "sun",
  locked: "neutral",
};

const STATE_NODE_CLASSES: Record<EpisodeState, string> = {
  done: "bg-success text-primary-foreground",
  next: "bg-sun text-sun-foreground ring-4 ring-sun/35",
  locked: "bg-secondary text-muted-foreground",
};

function correctCount(
  lesson: LessonPathEntry,
  answers: readonly LessonAnswerResult[],
  participantId: string | undefined,
): number {
  return lesson.quiz.filter(
    (item) => answerFor(answers, participantId, lesson, item.id)?.outcome === "correct",
  ).length;
}

function FeedbackLine({ result }: { result: LessonAnswerResult | undefined }): ReactNode {
  if (result === undefined) return null;
  const correct = result.outcome === "correct";
  const Icon = correct ? PartyPopper : RotateCcw;
  return (
    <p
      className={cn(correct ? noticeClass.ok : noticeClass.error, "mt-3 flex items-start gap-2")}
      role="status"
    >
      <Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0" strokeWidth={2.25} />
      {result.feedback}
    </p>
  );
}

function EpisodeHeader({ lesson, teamId }: { lesson: LessonPathEntry; teamId: string }): ReactNode {
  return (
    <div className="mt-5 grid items-center gap-4 sm:grid-cols-[15rem_1fr] sm:gap-5">
      <img
        alt={`Poster for ${lesson.title}`}
        className="aspect-video w-full rounded-2xl bg-muted object-cover ring-1 ring-border"
        loading="lazy"
        src={lessonPosterPath(teamId, lesson)}
      />
      <div>
        <p className="text-[0.8125rem] font-semibold tabular-nums text-muted-foreground">
          Lesson {lesson.number} · {formatLessonDuration(lesson.durationSeconds)}
        </p>
        <h3 className="mt-0.5 font-display text-xl font-bold leading-tight tracking-tight">
          {lesson.title}
        </h3>
        <a
          className={buttonClass("primary", "lg", "mt-4 w-full sm:w-auto sm:px-7")}
          href={LESSONS_HREF}
        >
          <Play aria-hidden="true" className="size-4.5 fill-current" strokeWidth={2.25} />
          Watch
        </a>
      </div>
    </div>
  );
}

function StepNode({ state, number }: { state: EpisodeState; number: number }): ReactNode {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "relative z-10 grid size-10 shrink-0 place-items-center rounded-full font-display text-base font-bold tabular-nums",
        STATE_NODE_CLASSES[state],
      )}
    >
      {state === "done" ? <Check className="size-5" strokeWidth={3} /> : null}
      {state === "next" ? number : null}
      {state === "locked" ? <Lock className="size-4" strokeWidth={2.25} /> : null}
    </span>
  );
}

function PathList({
  lessons,
  states,
  selected,
  onSelect,
}: {
  lessons: readonly LessonPathEntry[];
  states: readonly EpisodeState[];
  selected: LessonPathEntry | undefined;
  onSelect?: (lesson: LessonPathEntry) => void;
}): ReactNode {
  return (
    <ol aria-label="Lesson path" className="mt-4 space-y-2">
      {lessons.map((lesson, index) => {
        const state = states[index] ?? "locked";
        const isLast = index === lessons.length - 1;
        return (
          <li className="relative" key={episodeKey(lesson)}>
            <button
              aria-current={lesson === selected ? "step" : undefined}
              className="flex w-full items-center gap-3 rounded-2xl border-2 border-transparent px-3 py-2.5 text-left transition-colors enabled:hover:bg-muted aria-[current=step]:border-primary/40 aria-[current=step]:bg-accent disabled:cursor-default"
              disabled={onSelect === undefined || state === "locked"}
              onClick={() => onSelect?.(lesson)}
              type="button"
            >
              <StepNode number={lesson.number} state={state} />
              <span className="min-w-0 flex-1">
                <span className="block text-[0.8125rem] tabular-nums text-muted-foreground">
                  Lesson {lesson.number} · {formatLessonDuration(lesson.durationSeconds)}
                </span>
                <span
                  className={cn(
                    "block truncate text-[0.9375rem] font-semibold",
                    state === "locked" && "text-muted-foreground",
                  )}
                >
                  {lesson.title}
                </span>
              </span>
              <span className={pillClass(STATE_PILL_TONES[state])}>{STATE_LABELS[state]}</span>
            </button>
            {isLast ? null : (
              <span
                aria-hidden="true"
                className={cn(
                  "pointer-events-none absolute -bottom-4.5 left-7.5 top-12.5 z-0 w-1 rounded-full",
                  state === "done" ? "bg-success" : "bg-border",
                )}
              />
            )}
          </li>
        );
      })}
    </ol>
  );
}

function QuizProgress({
  lesson,
  answers,
  participantId,
}: {
  lesson: LessonPathEntry;
  answers: readonly LessonAnswerResult[];
  participantId: string | undefined;
}): ReactNode {
  const total = lesson.quiz.length;
  return (
    <div className="mt-6">
      <div className="flex items-baseline justify-between gap-3">
        <h4 className="font-display text-lg font-bold tracking-tight">Quick check</h4>
        <p className="text-[0.8125rem] font-semibold tabular-nums text-muted-foreground">
          {correctCount(lesson, answers, participantId)} of {total} right
        </p>
      </div>
      <div aria-hidden="true" className="mt-2 flex gap-1.5">
        {lesson.quiz.map((item) => {
          const outcome = answerFor(answers, participantId, lesson, item.id)?.outcome;
          return (
            <span
              className={cn(
                "h-2.5 flex-1 rounded-full",
                outcome === "correct" && "bg-success",
                outcome === "try_again" && "bg-danger/45",
                outcome === undefined && "bg-secondary",
              )}
              key={item.id}
            />
          );
        })}
      </div>
    </div>
  );
}

const CHOICE_LETTERS = "ABCDEFGH";

function choiceLetter(index: number): string {
  return CHOICE_LETTERS[index] ?? String(index + 1);
}

function choiceTileClass(result: LessonAnswerResult | undefined, index: number): string {
  const chosen = result?.answer === index;
  return cn(
    "flex min-h-14 w-full items-center gap-3 rounded-2xl border-2 border-b-4 bg-card px-3.5 py-2.5 text-left text-[0.9375rem] font-semibold leading-snug transition-[background-color,border-color]",
    !chosen && "border-border",
    chosen && result.outcome === "correct" && "border-success bg-success-soft text-success",
    chosen && result.outcome === "try_again" && "border-danger bg-danger-soft text-danger",
  );
}

function ChoiceMark({
  result,
  index,
}: {
  result: LessonAnswerResult | undefined;
  index: number;
}): ReactNode {
  const chosen = result?.answer === index;
  if (chosen && result.outcome === "correct") {
    return (
      <span
        aria-hidden="true"
        className="grid size-7 shrink-0 place-items-center rounded-lg bg-success text-primary-foreground"
      >
        <Check className="size-4" strokeWidth={3} />
      </span>
    );
  }
  if (chosen) {
    return (
      <span
        aria-hidden="true"
        className="grid size-7 shrink-0 place-items-center rounded-lg bg-danger text-primary-foreground"
      >
        <X className="size-4" strokeWidth={3} />
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      className="grid size-7 shrink-0 place-items-center rounded-lg border-2 border-border text-xs font-bold text-muted-foreground"
    >
      {choiceLetter(index)}
    </span>
  );
}

function QuestionHeading({
  item,
  index,
  total,
}: {
  item: LessonAnswerPrompt;
  index: number;
  total: number;
}): ReactNode {
  return (
    <>
      <p className="text-[0.8125rem] font-semibold tabular-nums text-muted-foreground">
        Question {index + 1} of {total}
      </p>
      <p className="mt-0.5 font-display text-lg font-bold leading-snug tracking-tight">
        {item.prompt}
      </p>
    </>
  );
}

function LessonComplete({
  lesson,
  answers,
  participantId,
}: {
  lesson: LessonPathEntry;
  answers: readonly LessonAnswerResult[];
  participantId: string | undefined;
}): ReactNode {
  if (!episodeDone(lesson, answers, participantId)) return null;
  return (
    <div className="mt-4 flex items-center gap-3 rounded-2xl bg-sun px-4 py-3 text-sun-foreground">
      <Trophy aria-hidden="true" className="size-6 shrink-0" strokeWidth={2} />
      <p className="text-[0.9375rem] font-semibold">Lesson complete. Great work!</p>
    </div>
  );
}

function PathProgress({ states }: { states: readonly EpisodeState[] }): ReactNode {
  const finished = states.filter((state) => state === "done").length;
  return (
    <p className="shrink-0 text-[0.8125rem] font-semibold tabular-nums text-muted-foreground">
      {finished} of {states.length} complete
    </p>
  );
}

const QUESTION_CARD_CLASS = "rounded-2xl border border-border bg-background/60 p-4 sm:p-5";

export function LessonAnswersShell({
  lessons,
  players,
  answers,
  teamId,
}: LessonAnswersProps): ReactNode {
  const participantId = players[0]?.participantId;
  const states = episodeStates(lessons, answers, participantId);
  const lesson = selectedEpisode(lessons, states, undefined);
  return (
    <div>
      <div className="flex items-center justify-between gap-3">
        <p className="flex min-w-0 items-center gap-2 text-sm">
          <Avatar name={players[0]?.label ?? ""} size="sm" />
          <span className="truncate font-semibold">Answering for {players[0]?.label}</span>
        </p>
        <PathProgress states={states} />
      </div>
      <PathList lessons={lessons} selected={lesson} states={states} />
      {lesson === undefined ? null : (
        <>
          <EpisodeHeader lesson={lesson} teamId={teamId} />
          <QuizProgress answers={answers} lesson={lesson} participantId={participantId} />
          <ol aria-label="Lesson questions" className="mt-4 space-y-3">
            {lesson.quiz.map((item, index) => {
              const result = answerFor(answers, participantId, lesson, item.id);
              return (
                <li className={QUESTION_CARD_CLASS} key={item.id}>
                  <QuestionHeading index={index} item={item} total={lesson.quiz.length} />
                  <ul className="mt-3 grid gap-2 sm:grid-cols-2">
                    {item.choices.map((choice, choiceIndex) => (
                      <li className={choiceTileClass(result, choiceIndex)} key={choice}>
                        <ChoiceMark index={choiceIndex} result={result} />
                        {choice}
                      </li>
                    ))}
                  </ul>
                  <FeedbackLine result={result} />
                </li>
              );
            })}
          </ol>
          <LessonComplete answers={answers} lesson={lesson} participantId={participantId} />
        </>
      )}
    </div>
  );
}

export function LessonAnswers({
  teamId,
  lessons,
  players,
  answers: initialAnswers,
  post,
  refreshCard = refreshPlayerCard,
}: LessonAnswersProps & {
  readonly post?: AnswerPoster;
  readonly refreshCard?: PlayerCardRefresher;
}): ReactNode {
  const [participantId, setParticipantId] = useState(players[0]?.participantId);
  const [answers, setAnswers] = useState<readonly LessonAnswerResult[]>(initialAnswers);
  const [chosenKey, setChosenKey] = useState<string | undefined>();
  const [pending, setPending] = useState<string | undefined>();
  const [failed, setFailed] = useState(false);
  const states = episodeStates(lessons, answers, participantId);
  const lesson = selectedEpisode(lessons, states, chosenKey);

  async function choose(episode: LessonPathEntry, quizId: string, choice: number) {
    if (participantId === undefined) return;
    setChosenKey(episodeKey(episode));
    setPending(quizId);
    setFailed(false);
    try {
      const result = await submitLessonAnswer(teamId, participantId, episode, quizId, choice, post);
      if (result === undefined) {
        setFailed(true);
      } else {
        setAnswers((current) => mergeLessonAnswer(current, result));
        if (result.outcome === "correct") void refreshCard(teamId, participantId).catch(() => null);
      }
    } catch {
      setFailed(true);
    } finally {
      setPending(undefined);
    }
  }

  return (
    <div>
      <div className="flex items-end justify-between gap-3">
        {players.length > 1 ? (
          <label className={cn(labelClass, "min-w-0")}>
            Answering for
            <select
              className={cn(fieldClass, "w-auto max-w-full pr-9")}
              onChange={(event) => {
                setParticipantId(event.currentTarget.value);
                setChosenKey(undefined);
              }}
              value={participantId}
            >
              {players.map((player) => (
                <option key={player.participantId} value={player.participantId}>
                  {player.label}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <p className="flex min-w-0 items-center gap-2 text-sm">
            <Avatar name={players[0]?.label ?? ""} size="sm" />
            <span className="truncate font-semibold">Answering for {players[0]?.label}</span>
          </p>
        )}
        <PathProgress states={states} />
      </div>
      <PathList
        lessons={lessons}
        onSelect={(entry) => setChosenKey(episodeKey(entry))}
        selected={lesson}
        states={states}
      />
      {lesson === undefined ? null : (
        <>
          <EpisodeHeader lesson={lesson} teamId={teamId} />
          <QuizProgress answers={answers} lesson={lesson} participantId={participantId} />
          <ol aria-label="Lesson questions" className="mt-4 space-y-3">
            {lesson.quiz.map((item, index) => {
              const result = answerFor(answers, participantId, lesson, item.id);
              return (
                <li className={QUESTION_CARD_CLASS} key={item.id}>
                  <QuestionHeading index={index} item={item} total={lesson.quiz.length} />
                  <div className="mt-3 grid gap-2 sm:grid-cols-2">
                    {item.choices.map((choice, choiceIndex) => (
                      <button
                        aria-pressed={result?.answer === choiceIndex}
                        className={cn(
                          choiceTileClass(result, choiceIndex),
                          "cursor-pointer focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/40 enabled:active:translate-y-px disabled:cursor-wait disabled:opacity-70",
                          result?.answer !== choiceIndex && "enabled:hover:bg-muted",
                        )}
                        disabled={pending === item.id}
                        key={choice}
                        onClick={() => void choose(lesson, item.id, choiceIndex)}
                        type="button"
                      >
                        <ChoiceMark index={choiceIndex} result={result} />
                        {choice}
                      </button>
                    ))}
                  </div>
                  <FeedbackLine result={result} />
                </li>
              );
            })}
          </ol>
          <LessonComplete answers={answers} lesson={lesson} participantId={participantId} />
        </>
      )}
      {failed ? (
        <p className={cn(noticeClass.error, "mt-3")} role="alert">
          That answer did not save. Try again.
        </p>
      ) : null}
    </div>
  );
}
