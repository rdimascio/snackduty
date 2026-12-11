import { inList } from "@lesto/db";
import type { Db } from "@lesto/db";

import { readInChunks } from "../lib/server/chunked-read";
import { people } from "../lib/server/identity";
import { participants } from "../lib/server/roster";
import type { TeamScope } from "../lib/server/teams";
import type {
  LessonAnswerPlayer,
  LessonAnswerResult,
  LessonPlayerEntry,
} from "./lesson-experience-model";
import { lessonCaptionsPath, lessonPosterPath, lessonVideoPath } from "./lesson-media-paths";
import { readTeamLesson } from "./lessons";
import type { LessonServices, PathLesson } from "./lessons";

export interface LessonExperienceData {
  readonly teamId: string;
  readonly seriesTitle: string;
  readonly lessons: readonly LessonPlayerEntry[];
  readonly players: readonly LessonAnswerPlayer[];
  readonly answers: readonly LessonAnswerResult[];
}

export function skillLabel(skill: string): string {
  const words = skill.split("-").filter((word) => word.length > 0);
  const [first = "", ...rest] = words;
  return [first.charAt(0).toUpperCase() + first.slice(1), ...rest].join(" ");
}

function playerEntry(
  services: LessonServices,
  teamId: string,
  lesson: PathLesson,
): LessonPlayerEntry {
  const media = services.catalog.episodeMedia(lesson);
  return {
    seriesId: lesson.seriesId,
    slug: lesson.slug,
    number: lesson.number,
    title: lesson.title,
    posterUrl: lessonPosterPath(teamId, lesson),
    durationSeconds: lesson.durationSeconds,
    ...(media === undefined ? {} : { videoPath: lessonVideoPath(teamId, lesson) }),
    captions: (media?.captions ?? []).map((caption) => ({
      lang: caption.lang,
      label: caption.label,
      src: lessonCaptionsPath(teamId, lesson, caption.lang),
    })),
    transcript: (media?.transcript ?? []).map(({ who, text }) => ({ who, text })),
    skills: (media?.skills ?? []).map(skillLabel),
    quiz: lesson.quiz.map((item) => ({ id: item.id, prompt: item.prompt, choices: item.choices })),
    ...(lesson.completedParticipants === undefined
      ? {}
      : { completedParticipants: lesson.completedParticipants }),
  };
}

/** Display names of the children whose progress the reader already may see. */
async function playerLabels(db: Db, participantIds: readonly string[]) {
  const children = await readInChunks(participantIds, (chunk) =>
    db
      .select()
      .from(participants)
      .where(inList(participants.id, [...chunk]))
      .all(),
  );
  const names = await readInChunks(
    children.map((child) => child.personId),
    (chunk) =>
      db
        .select()
        .from(people)
        .where(inList(people.id, [...chunk]))
        .all(),
  );
  return participantIds.map((participantId, index) => {
    const child = children.find((candidate) => candidate.id === participantId);
    const name = names.find((candidate) => candidate.id === child?.personId)?.displayName;
    return { participantId, label: name ?? `Player ${index + 1}` };
  });
}

export async function loadLessonExperience(
  services: LessonServices,
  personId: string,
  scope: TeamScope,
): Promise<LessonExperienceData | undefined> {
  const outcome = await readTeamLesson(services, personId, scope);
  if (!outcome.ok) return undefined;
  const { lessons, progress } = outcome.value;
  const [first] = lessons;
  if (first === undefined) return undefined;
  return {
    teamId: scope.teamId,
    seriesTitle: first.seriesTitle,
    lessons: lessons.map((lesson) => playerEntry(services, scope.teamId, lesson)),
    players: await playerLabels(
      services.db,
      progress.map((entry) => entry.participantId),
    ),
    answers: progress.flatMap((entry) =>
      entry.answers.map((answer) => ({
        participantId: answer.participantId,
        seriesId: answer.seriesId,
        episodeSlug: answer.episodeSlug,
        quizId: answer.quizId,
        answer: answer.answer,
        outcome: answer.outcome,
        feedback: answer.feedback,
      })),
    ),
  };
}
