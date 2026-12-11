import type { ReactNode } from "react";

import { GraduationCap, Play, Users } from "lucide-react";

import { buttonClass } from "../components/ui/styles";
import LessonAnswersIsland from "../islands/lesson-answers";
import { formatLessonDuration } from "./lesson-answers";
import type { LessonAnswerPlayer, LessonPathEntry } from "./lesson-answers";
import type { LessonCardData, PathLesson } from "./lessons";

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
    <ol aria-label="Lesson path" className="space-y-3">
      {lessons.map((lesson) => (
        <li
          className="grid grid-cols-[7.5rem_1fr] items-center gap-3 rounded-2xl border border-border p-3 sm:grid-cols-[11rem_1fr] sm:gap-4"
          key={`${lesson.seriesId}/${lesson.slug}`}
        >
          <img
            alt={`Poster for ${lesson.title}`}
            className="aspect-video w-full rounded-xl bg-muted object-cover ring-1 ring-border"
            loading="lazy"
            src={lesson.posterUrl}
          />
          <div className="min-w-0">
            <p className="text-[0.8125rem] tabular-nums text-muted-foreground">
              Lesson {lesson.number} · {formatLessonDuration(lesson.durationSeconds)}
            </p>
            <h3 className="text-[0.9375rem] font-semibold leading-snug">{lesson.title}</h3>
            {lesson.completedParticipants === undefined ? null : (
              <p className="mt-1 flex items-center gap-1.5 text-[0.8125rem] font-medium text-muted-foreground">
                <Users aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={2} />
                {completedLabel(lesson.completedParticipants)}
              </p>
            )}
            <a
              className={buttonClass("secondary", "sm", "mt-2")}
              href={lesson.pageUrl}
              rel="noopener noreferrer"
              target="_blank"
            >
              <Play aria-hidden="true" className="size-3.5 fill-current" strokeWidth={2.25} />
              Watch
            </a>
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
    <div className="mt-6 border-t border-border pt-4">
      <h3 className="text-sm font-semibold">Team progress</h3>
      <ul aria-label="Team progress" className="mt-2 space-y-1.5 text-sm text-muted-foreground">
        {counted.map(({ lesson, count }) => (
          <li className="flex items-start gap-2" key={`${lesson.seriesId}/${lesson.slug}`}>
            <Users aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" strokeWidth={2} />
            <span>
              {lesson.number}. {lesson.title}: {completedLabel(count)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function LessonPathCard({ teamId, lessons, progress, players }: LessonCardProps): ReactNode {
  const seriesTitle = lessons[0]?.seriesTitle ?? "Lessons";
  return (
    <section
      aria-label="Lessons"
      className="overflow-hidden rounded-3xl border border-border bg-card shadow-card"
    >
      <div className="flex items-center gap-3 bg-primary px-4 py-4 text-primary-foreground sm:px-5">
        <span className="grid size-11 shrink-0 place-items-center rounded-2xl bg-sun text-sun-foreground shadow-card">
          <GraduationCap aria-hidden="true" className="size-6" strokeWidth={2} />
        </span>
        <div className="min-w-0">
          <p className="text-[0.8125rem] font-semibold text-primary-foreground/80">Lessons</p>
          <h2 className="truncate font-display text-xl font-bold leading-tight tracking-tight">
            {seriesTitle}
          </h2>
        </div>
      </div>
      <div className="p-4 sm:p-5">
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
      </div>
    </section>
  );
}
