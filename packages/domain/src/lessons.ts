import { z } from "zod";

export const REEL_EPISODE_CONTRACT = "reel.episode/v0";
export const REEL_CATALOG_CONTRACT = "reel.catalog/v0";

const kebabIdSchema = z.string().regex(/^[a-z0-9-]+$/);

export const ageBandSchema = z
  .strictObject({
    min: z.number().int().min(0).max(18),
    max: z.number().int().min(0).max(18),
  })
  .refine((band) => band.min <= band.max, { message: "Age band min must not exceed max" });
export type AgeBand = z.infer<typeof ageBandSchema>;

export const PILOT_AGE_BAND: AgeBand = { min: 5, max: 7 };

export function resolveLessonAgeBand(seasonBand: AgeBand | undefined): AgeBand {
  return seasonBand ?? PILOT_AGE_BAND;
}

export const seasonLessonAgeBandInputSchema = z.strictObject({
  lessonAgeBand: ageBandSchema.nullable(),
});
export type SeasonLessonAgeBandInput = z.infer<typeof seasonLessonAgeBandInputSchema>;

export const lessonQuizItemSchema = z.strictObject({
  id: kebabIdSchema,
  prompt: z.string().min(1),
  choices: z.array(z.string().min(1)).min(2).max(4),
  answer: z.number().int().min(0),
  feedback: z.strictObject({ correct: z.string().min(1), wrong: z.string().min(1) }),
});
export type LessonQuizItem = z.infer<typeof lessonQuizItemSchema>;

export const lessonSchema = z.strictObject({
  seriesId: kebabIdSchema,
  seriesTitle: z.string().min(1),
  slug: kebabIdSchema,
  number: z.number().int().min(1),
  title: z.string().min(1),
  ages: ageBandSchema,
  pageUrl: z.url({ protocol: /^https$/ }),
  posterUrl: z.url({ protocol: /^https$/ }),
  durationSeconds: z.number().positive(),
  quiz: z.array(lessonQuizItemSchema).min(1).max(3),
});
export type Lesson = z.infer<typeof lessonSchema>;

export type PublicLessonQuizItem = Omit<LessonQuizItem, "answer" | "feedback">;
export type PublicLesson = Omit<Lesson, "quiz"> & {
  readonly quiz: readonly PublicLessonQuizItem[];
};

export function publicLesson(lesson: Lesson): PublicLesson {
  return {
    ...lesson,
    quiz: lesson.quiz.map(({ answer: _answer, feedback: _feedback, ...item }) => item),
  };
}

export const lessonOutcomeSchema = z.enum(["correct", "try_again"]);
export type LessonOutcome = z.infer<typeof lessonOutcomeSchema>;

export const lessonAnswerInputSchema = z.strictObject({
  participantId: z.string().trim().min(1),
  seriesId: kebabIdSchema,
  episodeSlug: kebabIdSchema,
  quizId: kebabIdSchema,
  answer: z.number().int().min(0).max(3),
});
export type LessonAnswerInput = z.infer<typeof lessonAnswerInputSchema>;

export const lessonAnswerRecordSchema = z.strictObject({
  participantId: z.string().min(1),
  seriesId: kebabIdSchema,
  episodeSlug: kebabIdSchema,
  quizId: kebabIdSchema,
  answer: z.number().int().min(0),
  outcome: lessonOutcomeSchema,
  answeredAt: z.iso.datetime(),
});
export type LessonAnswerRecord = z.infer<typeof lessonAnswerRecordSchema>;

export function lessonFitsAgeBand(lesson: Pick<Lesson, "ages">, band: AgeBand): boolean {
  return lesson.ages.min <= band.min && lesson.ages.max >= band.max;
}

export function lessonPath(lessons: readonly Lesson[], band: AgeBand): Lesson[] {
  return lessons
    .filter((lesson) => lessonFitsAgeBand(lesson, band))
    .toSorted(
      (left, right) =>
        left.seriesId.localeCompare(right.seriesId) ||
        left.number - right.number ||
        left.slug.localeCompare(right.slug),
    );
}

export function isSameEpisode(
  lesson: Pick<Lesson, "seriesId" | "slug">,
  episode: Pick<LessonAnswerRecord, "seriesId" | "episodeSlug">,
): boolean {
  return lesson.seriesId === episode.seriesId && lesson.slug === episode.episodeSlug;
}

export function lessonOutcomeFor(item: LessonQuizItem, answer: number): LessonOutcome {
  return item.answer === answer ? "correct" : "try_again";
}

export function lessonCompleted(
  lesson: Pick<Lesson, "quiz">,
  answers: readonly Pick<LessonAnswerRecord, "quizId" | "outcome">[],
): boolean {
  const correct = new Set(
    answers.filter((answer) => answer.outcome === "correct").map((answer) => answer.quizId),
  );
  return lesson.quiz.every((item) => correct.has(item.id));
}
