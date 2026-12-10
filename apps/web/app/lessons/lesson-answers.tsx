import type { ReactNode } from "react";
import { useState } from "react";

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

function answerFor(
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

function episodeDone(
  lesson: LessonPathEntry,
  answers: readonly LessonAnswerResult[],
  participantId: string | undefined,
): boolean {
  return lesson.quiz.every(
    (item) => answerFor(answers, participantId, lesson, item.id)?.outcome === "correct",
  );
}

export function episodeStates(
  lessons: readonly LessonPathEntry[],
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

export function selectedEpisode(
  lessons: readonly LessonPathEntry[],
  states: readonly EpisodeState[],
  chosenKey: string | undefined,
): LessonPathEntry | undefined {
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

function FeedbackLine({ result }: { result: LessonAnswerResult | undefined }): ReactNode {
  if (result === undefined) return null;
  return (
    <p
      className={
        result.outcome === "correct"
          ? "mt-3 text-sm font-semibold text-primary"
          : "mt-3 text-sm font-semibold text-muted-foreground"
      }
      role="status"
    >
      {result.feedback}
    </p>
  );
}

function EpisodeHeader({ lesson }: { lesson: LessonPathEntry }): ReactNode {
  return (
    <div className="mt-5 grid gap-5 sm:grid-cols-[14rem_1fr]">
      <img
        alt={`Poster for ${lesson.title}`}
        className="aspect-video w-full rounded-xl object-cover"
        loading="lazy"
        src={lesson.posterUrl}
      />
      <div>
        <h3 className="text-xl font-bold">{lesson.title}</h3>
        <p className="mt-1 text-sm text-muted-foreground">
          Lesson {lesson.number} · {formatLessonDuration(lesson.durationSeconds)}
        </p>
        <a
          className="mt-4 inline-block rounded-lg bg-primary px-4 py-2 font-semibold text-primary-foreground"
          href={lesson.pageUrl}
          rel="noopener noreferrer"
          target="_blank"
        >
          Watch
        </a>
      </div>
    </div>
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
        const label = `${lesson.number}. ${lesson.title}`;
        return (
          <li key={episodeKey(lesson)}>
            <button
              aria-current={lesson === selected ? "step" : undefined}
              className="flex w-full items-center justify-between rounded-lg border border-border px-3 py-2 text-left text-sm font-semibold aria-[current=step]:border-primary disabled:opacity-60"
              disabled={onSelect === undefined || state === "locked"}
              onClick={() => onSelect?.(lesson)}
              type="button"
            >
              <span>{label}</span>
              <span className="text-muted-foreground">{STATE_LABELS[state]}</span>
            </button>
          </li>
        );
      })}
    </ol>
  );
}

export function LessonAnswersShell({ lessons, players, answers }: LessonAnswersProps): ReactNode {
  const participantId = players[0]?.participantId;
  const states = episodeStates(lessons, answers, participantId);
  const lesson = selectedEpisode(lessons, states, undefined);
  return (
    <div className="mt-5">
      <PathList lessons={lessons} selected={lesson} states={states} />
      {lesson === undefined ? null : (
        <>
          <EpisodeHeader lesson={lesson} />
          <ol aria-label="Lesson questions" className="mt-5 space-y-4">
            {lesson.quiz.map((item) => (
              <li className="rounded-xl border border-border p-4" key={item.id}>
                <p className="font-semibold">{item.prompt}</p>
                <ul className="mt-2 list-disc space-y-1 pl-5 text-sm">
                  {item.choices.map((choice) => (
                    <li key={choice}>{choice}</li>
                  ))}
                </ul>
                <FeedbackLine result={answerFor(answers, participantId, lesson, item.id)} />
              </li>
            ))}
          </ol>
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
    <div className="mt-5">
      {players.length > 1 ? (
        <label className="block text-sm font-semibold">
          Answering for
          <select
            className="mt-1 block rounded-lg border border-border bg-background px-3 py-2"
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
        <p className="text-sm font-semibold">Answering for {players[0]?.label}</p>
      )}
      <PathList
        lessons={lessons}
        onSelect={(entry) => setChosenKey(episodeKey(entry))}
        selected={lesson}
        states={states}
      />
      {lesson === undefined ? null : (
        <>
          <EpisodeHeader lesson={lesson} />
          <ol aria-label="Lesson questions" className="mt-4 space-y-4">
            {lesson.quiz.map((item) => {
              const result = answerFor(answers, participantId, lesson, item.id);
              return (
                <li className="rounded-xl border border-border p-4" key={item.id}>
                  <p className="font-semibold">{item.prompt}</p>
                  <div className="mt-3 flex flex-wrap gap-2">
                    {item.choices.map((choice, index) => (
                      <button
                        aria-pressed={result?.answer === index}
                        className="rounded-lg border border-border px-3 py-2 text-sm font-semibold aria-pressed:bg-primary aria-pressed:text-primary-foreground"
                        disabled={pending === item.id}
                        key={choice}
                        onClick={() => void choose(lesson, item.id, index)}
                        type="button"
                      >
                        {choice}
                      </button>
                    ))}
                  </div>
                  <FeedbackLine result={result} />
                </li>
              );
            })}
          </ol>
        </>
      )}
      {failed ? (
        <p className="mt-3 text-sm text-muted-foreground" role="alert">
          That answer did not save. Try again.
        </p>
      ) : null}
    </div>
  );
}
