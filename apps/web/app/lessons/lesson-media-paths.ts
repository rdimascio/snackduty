import type { Lesson } from "@snackday/domain";

export type EpisodeKey = Pick<Lesson, "seriesId" | "slug">;

export const LESSON_MEDIA_PREFIX = "/media/lessons";

function segment(value: string): string {
  return encodeURIComponent(value);
}

function episodeBase(teamId: string, episode: EpisodeKey): string {
  return `${LESSON_MEDIA_PREFIX}/${segment(teamId)}/${segment(episode.seriesId)}/${segment(episode.slug)}`;
}

export function lessonVideoPath(teamId: string, episode: EpisodeKey): string {
  return `${episodeBase(teamId, episode)}/video`;
}

export function lessonPosterPath(teamId: string, episode: EpisodeKey): string {
  return `${episodeBase(teamId, episode)}/poster`;
}

export function lessonCaptionsPath(teamId: string, episode: EpisodeKey, lang: string): string {
  return `${episodeBase(teamId, episode)}/captions/${segment(lang)}`;
}
