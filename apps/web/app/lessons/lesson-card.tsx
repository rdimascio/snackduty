import type { ReactNode } from "react";

import LessonAnswersIsland from "../islands/lesson-answers";
import { formatLessonDuration } from "./lesson-answers";
import type { LessonAnswerPlayer, LessonPathEntry } from "./lesson-answers";
import type { LessonCardData, PathLesson } from "./lessons";

export { formatLessonDuration } from "./lesson-answers";

export interface LessonCardProps extends LessonCardData {
  readonly players: readonly LessonAnswerPlayer[];
}

function completedLabel(count: number): string {
  return `${count} ${count === 1 ? "player" : "players"} finished this lesson`;
}

function pathEntry(lesson: PathLesson): LessonPathEntry {
  return {
    seriesId: lesson.seriesId,
    slug: lesson.slug,
    number: lesson.number,
    title: lesson.title,
    pageUrl: lesson.pageUrl,
    posterUrl: lesson.posterUrl,
    durationSeconds: lesson.durationSeconds,
    quiz: lesson.quiz.map((item) => ({ id: item.id, prompt: item.prompt, choices: item.choices })),
  };
}

function PathOverview({ lessons }: { lessons: readonly PathLesson[] }): ReactNode {
  return (
    <ol aria-label="Lesson path" className="mt-4 space-y-4">
      {lessons.map((lesson) => (
        <li
          className="grid gap-4 rounded-xl border border-border p-4 sm:grid-cols-[10rem_1fr]"
          key={`${lesson.seriesId}/${lesson.slug}`}
        >
          <img
            alt={`Poster for ${lesson.title}`}
            className="aspect-video w-full rounded-lg object-cover"
            loading="lazy"
            src={lesson.posterUrl}
          />
          <div>
            <h3 className="font-bold">
              {lesson.number}. {lesson.title}
            </h3>
            <p className="mt-1 text-sm text-muted-foreground">
              {formatLessonDuration(lesson.durationSeconds)}
            </p>
            <a
              className="mt-2 inline-block text-sm font-semibold text-primary"
              href={lesson.pageUrl}
              rel="noopener noreferrer"
              target="_blank"
            >
              Watch
            </a>
            {lesson.completedParticipants === undefined ? null : (
              <p className="mt-2 text-sm font-semibold">
                {completedLabel(lesson.completedParticipants)}
              </p>
            )}
          </div>
        </li>
      ))}
    </ol>
  );
}

function TeamProgress({ lessons }: { lessons: readonly PathLesson[] }): ReactNode {
  const counted = lessons.flatMap((lesson) =>
    lesson.completedParticipants === undefined
      ? []
      : [{ lesson, count: lesson.completedParticipants }],
  );
  if (counted.length === 0) return null;
  return (
    <ul aria-label="Team progress" className="mt-5 space-y-1 text-sm">
      {counted.map(({ lesson, count }) => (
        <li key={`${lesson.seriesId}/${lesson.slug}`}>
          {lesson.number}. {lesson.title}: {completedLabel(count)}
        </li>
      ))}
    </ul>
  );
}

export function LessonPathCard({ teamId, lessons, progress, players }: LessonCardProps): ReactNode {
  const seriesTitle = lessons[0]?.seriesTitle ?? "Lessons";
  return (
    <section
      aria-label="Lessons"
      className="rounded-2xl border border-border bg-card p-5 shadow-sm"
    >
      <p className="text-sm font-bold text-primary">Lessons</p>
      <h2 className="mt-1 text-xl font-bold">{seriesTitle}</h2>
      {players.length === 0 ? (
        <PathOverview lessons={lessons} />
      ) : (
        <LessonAnswersIsland
          answers={progress.flatMap((entry) =>
            entry.answers.map((answer) => ({
              participantId: answer.participantId,
              seriesId: answer.seriesId,
              episodeSlug: answer.episodeSlug,
              quizId: answer.quizId,
              answer: answer.answer,
              outcome: answer.outcome,
              feedback: answer.feedback,
            })),
          )}
          lessons={lessons.map(pathEntry)}
          players={players}
          teamId={teamId}
        />
      )}
      {players.length === 0 ? null : <TeamProgress lessons={lessons} />}
    </section>
  );
}
