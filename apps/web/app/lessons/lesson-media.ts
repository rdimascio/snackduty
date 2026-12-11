import type { AnyLestoResponse, Context, Lesto } from "@lesto/web";
import type { Lesson } from "@snackday/domain";

import type { SessionService as Sessions } from "../lib/server/application-contracts";
import { authenticatedAdult } from "../lib/server/identity";
import { requestTeamScope } from "../lib/server/teams";
import type { TeamScope } from "../lib/server/teams";
import { REEL_MEDIA_ORIGIN } from "../server/content-security-policy";
import type { EpisodeMedia } from "./reel-contract";
import { teamPathLesson } from "./lessons";
import type { LessonServices } from "./lessons";

export type MediaFetch = (url: string, init: RequestInit) => Promise<Response>;

type EpisodeKey = Pick<Lesson, "seriesId" | "slug">;

export const LESSON_MEDIA_PREFIX = "/media/lessons";

const VIDEO_ROUTE = "/media/lessons/:teamId/:seriesId/:slug/video";

const CAPTIONS_ROUTE = "/media/lessons/:teamId/:seriesId/:slug/captions/:lang";

/** Upstream origins the media routes stream from; a manifest URL anywhere else is refused. */
export const LESSON_MEDIA_ORIGINS: ReadonlySet<string> = new Set([REEL_MEDIA_ORIGIN]);

const UPSTREAM_HEADERS_TIMEOUT_MS = 10_000;

const MAX_CAPTIONS_CHARACTERS = 512 * 1_024;

const SINGLE_BYTE_RANGE = /^bytes=(?:\d+-\d*|-\d+)$/u;

const WEBVTT_SIGNATURE = /^﻿?WEBVTT(?:[ \t\r\n]|$)/u;

const VIDEO_TYPE_PREFIX = "video/";

const CAPTIONS_TYPE = "text/vtt; charset=utf-8";

const MEDIA_CACHE_CONTROL = "private, max-age=3600";

const STREAMED_STATUSES: ReadonlySet<number> = new Set([200, 206]);

const RANGE_NOT_SATISFIABLE = 416;

const PASSED_THROUGH_HEADERS = ["content-length", "accept-ranges", "content-range"] as const;

function segment(value: string): string {
  return encodeURIComponent(value);
}

function episodeBase(teamId: string, episode: EpisodeKey): string {
  return `${LESSON_MEDIA_PREFIX}/${segment(teamId)}/${segment(episode.seriesId)}/${segment(episode.slug)}`;
}

export function lessonVideoPath(teamId: string, episode: EpisodeKey): string {
  return `${episodeBase(teamId, episode)}/video`;
}

export function lessonCaptionsPath(teamId: string, episode: EpisodeKey, lang: string): string {
  return `${episodeBase(teamId, episode)}/captions/${segment(lang)}`;
}

export function isAllowedMediaUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && LESSON_MEDIA_ORIGINS.has(parsed.origin);
  } catch {
    return false;
  }
}

const notFound: AnyLestoResponse = {
  status: 404,
  headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  body: JSON.stringify({ error: "media not found" }),
};

const unauthenticated: AnyLestoResponse = {
  status: 401,
  headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  body: JSON.stringify({ error: "authentication required" }),
};

const badGateway: AnyLestoResponse = {
  status: 502,
  headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  body: JSON.stringify({ error: "media unavailable" }),
};

function logUpstreamFailure(kind: MediaKind, status: number | undefined): void {
  console.warn(
    JSON.stringify({
      level: "warn",
      event: "lessons.media_upstream_failed",
      kind,
      ...(status === undefined ? {} : { status }),
    }),
  );
}

type MediaKind = "video" | "captions";

interface MediaRequest {
  readonly scope: TeamScope;
  readonly episode: EpisodeKey;
  readonly cookie: string | undefined;
  readonly range: string | undefined;
}

const globalFetch: MediaFetch = (url, init) => globalThis.fetch(url, init);

async function upstreamWithin<T>(
  fetchMedia: MediaFetch,
  url: string,
  headers: Record<string, string>,
  read: (response: Response) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_HEADERS_TIMEOUT_MS);
  try {
    const response = await fetchMedia(url, {
      headers,
      redirect: "error",
      signal: controller.signal,
    });
    return await read(response);
  } finally {
    clearTimeout(timer);
  }
}

function mediaHeaders(upstream: Response, contentType: string): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": contentType,
    "cache-control": MEDIA_CACHE_CONTROL,
    "x-content-type-options": "nosniff",
    "cross-origin-resource-policy": "same-origin",
  };
  for (const name of PASSED_THROUGH_HEADERS) {
    const value = upstream.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  return headers;
}

function upstreamRequestHeaders(kind: MediaKind, range: string | undefined) {
  const accept = kind === "video" ? "video/*" : "text/vtt";
  const forwardedRange = range !== undefined && SINGLE_BYTE_RANGE.test(range) ? range : undefined;
  return forwardedRange === undefined ? { accept } : { accept, range: forwardedRange };
}

async function streamVideo(
  fetchMedia: MediaFetch,
  url: string,
  range: string | undefined,
): Promise<AnyLestoResponse> {
  return upstreamWithin(
    fetchMedia,
    url,
    upstreamRequestHeaders("video", range),
    async (upstream) => {
      if (upstream.status === RANGE_NOT_SATISFIABLE) {
        await upstream.body?.cancel();
        return {
          status: RANGE_NOT_SATISFIABLE,
          headers: mediaHeaders(upstream, "text/plain; charset=utf-8"),
          body: "",
        };
      }
      const contentType = upstream.headers.get("content-type") ?? "";
      if (!STREAMED_STATUSES.has(upstream.status) || !contentType.startsWith(VIDEO_TYPE_PREFIX)) {
        await upstream.body?.cancel();
        logUpstreamFailure("video", upstream.status);
        return badGateway;
      }
      return {
        status: upstream.status,
        headers: { "accept-ranges": "bytes", ...mediaHeaders(upstream, contentType) },
        body: upstream.body ?? "",
      };
    },
  );
}

async function readCaptions(fetchMedia: MediaFetch, url: string): Promise<AnyLestoResponse> {
  return upstreamWithin(
    fetchMedia,
    url,
    upstreamRequestHeaders("captions", undefined),
    async (upstream) => {
      if (upstream.status !== 200) {
        await upstream.body?.cancel();
        logUpstreamFailure("captions", upstream.status);
        return badGateway;
      }
      const text = await upstream.text();
      if (text.length > MAX_CAPTIONS_CHARACTERS || !WEBVTT_SIGNATURE.test(text)) {
        logUpstreamFailure("captions", upstream.status);
        return badGateway;
      }
      const headers = mediaHeaders(upstream, CAPTIONS_TYPE);
      delete headers["content-length"];
      delete headers["content-range"];
      return { status: 200, headers, body: text };
    },
  );
}

function captionsUrl(media: EpisodeMedia, lang: string): string | undefined {
  return media.captions.find((caption) => caption.lang === lang)?.url;
}

async function mediaResponse(
  services: LessonServices,
  sessions: Sessions,
  fetchMedia: MediaFetch,
  request: MediaRequest,
  pick: (media: EpisodeMedia) => string | undefined,
  kind: MediaKind,
): Promise<AnyLestoResponse> {
  const identity = await authenticatedAdult(services.db, sessions, request.cookie);
  if (identity === undefined) return unauthenticated;
  const lesson = await teamPathLesson(services, identity.person.id, request.scope, request.episode);
  const media = lesson === undefined ? undefined : services.catalog.episodeMedia(lesson);
  const url = media === undefined ? undefined : pick(media);
  if (url === undefined || !isAllowedMediaUrl(url)) return notFound;
  try {
    return kind === "video"
      ? await streamVideo(fetchMedia, url, request.range)
      : await readCaptions(fetchMedia, url);
  } catch {
    logUpstreamFailure(kind, undefined);
    return badGateway;
  }
}

async function mediaRequest(
  services: LessonServices,
  c: Context<typeof VIDEO_ROUTE> | Context<typeof CAPTIONS_ROUTE>,
): Promise<MediaRequest> {
  return {
    scope: await requestTeamScope(services.db, c, c.param("teamId")),
    episode: { seriesId: c.param("seriesId"), slug: c.param("slug") },
    cookie: c.header("cookie"),
    range: c.header("range"),
  };
}

/** Same-origin video and captions for the team's lesson path, streamed from the validated manifest only. */
export function registerLessonMediaRoutes(
  app: Lesto,
  sessions: Sessions,
  services: LessonServices,
  fetchMedia: MediaFetch = globalFetch,
): Lesto {
  return app
    .get(VIDEO_ROUTE, async (c) =>
      mediaResponse(
        services,
        sessions,
        fetchMedia,
        await mediaRequest(services, c),
        (media) => media.video,
        "video",
      ),
    )
    .get(CAPTIONS_ROUTE, async (c) => {
      const lang = c.param("lang");
      return mediaResponse(
        services,
        sessions,
        fetchMedia,
        await mediaRequest(services, c),
        (media) => captionsUrl(media, lang),
        "captions",
      );
    });
}
