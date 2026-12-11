import type { ReactNode } from "react";

import { ArrowRight, Play, Sparkles, Trophy, Users } from "lucide-react";

import { lessonPosterPath } from "./lesson-media-paths";
import { CoachMascot } from "./coach-mascot";
import { episodeDone, episodeStates, formatLessonDuration, LESSONS_HREF } from "./lesson-answers";
import type { LessonAnswerPlayer, LessonAnswerResult } from "./lesson-answers";
import type { LessonCardData, PathLesson } from "./lessons";

export interface LessonCardProps extends LessonCardData {
  readonly players: readonly LessonAnswerPlayer[];
}

function progressAnswers(progress: LessonCardData["progress"]): LessonAnswerResult[] {
  return progress.flatMap((entry) =>
    entry.answers.map((answer) => ({
      participantId: answer.participantId,
      seriesId: answer.seriesId,
      episodeSlug: answer.episodeSlug,
      quizId: answer.quizId,
      answer: answer.answer,
      outcome: answer.outcome,
      feedback: answer.feedback,
    })),
  );
}

interface Featured {
  readonly lesson: PathLesson;
  readonly done: number;
  readonly allDone: boolean;
}

function featuredLesson(
  lessons: readonly PathLesson[],
  answers: readonly LessonAnswerResult[],
  participantId: string | undefined,
): Featured | undefined {
  const states = episodeStates(lessons, answers, participantId);
  const next = states.indexOf("next");
  const lesson = lessons[next] ?? lessons[0];
  if (lesson === undefined) return undefined;
  return {
    lesson,
    done: lessons.filter((entry) => episodeDone(entry, answers, participantId)).length,
    allDone: next === -1,
  };
}

function callToAction(answering: boolean, allDone: boolean): string {
  if (!answering) return "Watch lessons";
  return allDone ? "Watch again" : "Start lesson";
}

function finishedLabel(count: number): string {
  return `${count} ${count === 1 ? "player" : "players"} finished this lesson`;
}

/** Home's compact "Lesson of the week" card; the lessons live in-app at `/app/lessons`. */
export function LessonPathCard({ lessons, progress, players, teamId }: LessonCardProps): ReactNode {
  const participantId = players[0]?.participantId;
  const featured = featuredLesson(lessons, progressAnswers(progress), participantId);
  if (featured === undefined) return null;
  const { lesson, done, allDone } = featured;
  const answering = participantId !== undefined;
  return (
    <section aria-label="Lessons" className="lesson-surface lesson-home-card">
      <div className="lesson-home-poster">
        <img
          alt={`Poster for ${lesson.title}`}
          className="lesson-home-poster-image"
          loading="lazy"
          src={lessonPosterPath(teamId, lesson)}
        />
        <span aria-hidden="true" className="lesson-home-play">
          <Play className="size-6 translate-x-0.5 fill-current" />
        </span>
      </div>
      <div className="lesson-home-body">
        <p className="lesson-pill">
          <Sparkles aria-hidden="true" className="size-3.5" strokeWidth={2.5} />
          Lesson of the week
        </p>
        <h2 className="lesson-home-title">{lesson.title}</h2>
        <p className="lesson-home-meta">
          {lesson.seriesTitle} · Lesson {lesson.number} ·{" "}
          {formatLessonDuration(lesson.durationSeconds)}
        </p>
        {answering ? (
          <p className="lesson-stat">
            <Trophy aria-hidden="true" className="size-4" strokeWidth={2.5} />
            {done} of {lessons.length} complete
          </p>
        ) : null}
        {lesson.completedParticipants === undefined ? null : (
          <p className="lesson-home-meta">
            <Users aria-hidden="true" className="size-3.5" strokeWidth={2.25} />
            {finishedLabel(lesson.completedParticipants)}
          </p>
        )}
        <a className="lesson-btn lesson-btn-field lesson-home-cta" href={LESSONS_HREF}>
          {callToAction(answering, allDone)}
          <ArrowRight aria-hidden="true" className="size-5" strokeWidth={3} />
        </a>
      </div>
      <CoachMascot className="lesson-home-mascot" />
    </section>
  );
}
