import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { REEL_CATALOG_URL } from "../../apps/web/app/lessons/catalog";
import { REEL_MEDIA_ORIGIN } from "../../apps/web/app/server/content-security-policy";
import { REEL_CATALOG_CONTRACT, REEL_EPISODE_CONTRACT } from "../../packages/domain/src/lessons";

const LEARN_ORIGIN = new URL(REEL_CATALOG_URL).origin;

export const FIXTURE_MANIFEST_URL = `${LEARN_ORIGIN}/e2e/fixture-episode.json`;
export const FIXTURE_POSTER_URL = `${REEL_MEDIA_ORIGIN}/e2e/fixture-poster.png`;
export const FIXTURE_POSTER_FILE = fileURLToPath(
  new URL("./fixtures/lesson-poster.png", import.meta.url),
);

export const SECOND_FIXTURE_MANIFEST_URL = `${LEARN_ORIGIN}/e2e/second-fixture-episode.json`;

export const FIXTURE_VIDEO_URL = `${REEL_MEDIA_ORIGIN}/e2e/fixture-video.webm`;
export const FIXTURE_VIDEO_FILE = fileURLToPath(
  new URL("./fixtures/lesson-video.webm", import.meta.url),
);
export const FIXTURE_CAPTIONS_URL = `${REEL_MEDIA_ORIGIN}/e2e/fixture.vtt`;
export const FIXTURE_CAPTIONS_VTT = [
  "WEBVTT",
  "",
  "1",
  "00:00:00.000 --> 00:00:01.000",
  "<v Coach>Get in ready position and watch the ball.",
  "",
].join("\n");

export const FIXTURE_LESSON = {
  seriesId: "e2e-fixture-series",
  slug: "e2e-ready-position",
  title: "E2E Ready Position",
  quizId: "e2e-ready-check",
  correctAnswer: 1,
} as const;

export const SECOND_FIXTURE_LESSON = {
  seriesId: FIXTURE_LESSON.seriesId,
  slug: "e2e-run-to-first",
  title: "E2E Run to First",
  quizId: "e2e-run-check",
  correctAnswer: 0,
} as const;

const FIXTURE_EPISODE = {
  schema: REEL_EPISODE_CONTRACT,
  series: {
    id: FIXTURE_LESSON.seriesId,
    title: "E2E Fixture Series",
    site: `${LEARN_ORIGIN}/e2e/`,
  },
  episode: {
    slug: FIXTURE_LESSON.slug,
    number: 1,
    title: FIXTURE_LESSON.title,
    blurb: "A deterministic lesson for the browser suite.",
    ages: { min: 2, max: 18 },
    version: "v1",
    page: `${LEARN_ORIGIN}/e2e/ready-position/`,
  },
  media: {
    video: FIXTURE_VIDEO_URL,
    poster: FIXTURE_POSTER_URL,
    captions: [{ lang: "en", label: "English", url: FIXTURE_CAPTIONS_URL }],
    seconds: 60,
  },
  skills: ["ready-position", "watch-the-ball"],
  quiz: [
    {
      id: FIXTURE_LESSON.quizId,
      prompt: "Where are your hands in ready position?",
      choices: ["On your hips", "Out in front, glove open"],
      answer: FIXTURE_LESSON.correctAnswer,
      feedback: { correct: "Yes, glove open and ready.", wrong: "Try again: hands out front." },
      skill: "ready-position",
    },
    {
      id: "e2e-eyes-check",
      prompt: "What do you watch as the pitch comes in?",
      choices: ["The ball", "The crowd"],
      answer: 0,
      feedback: { correct: "Yes, eyes on the ball.", wrong: "Try again: watch the ball." },
      skill: "watch-the-ball",
    },
  ],
  transcript: [{ who: "Coach", text: "Get in ready position and watch the ball." }],
  publishedAt: "2026-01-05T00:00:00.000Z",
} as const;

const SECOND_FIXTURE_EPISODE = {
  ...FIXTURE_EPISODE,
  episode: {
    ...FIXTURE_EPISODE.episode,
    slug: SECOND_FIXTURE_LESSON.slug,
    number: 2,
    title: SECOND_FIXTURE_LESSON.title,
    blurb: "A second deterministic lesson for the course path.",
    page: `${LEARN_ORIGIN}/e2e/run-to-first/`,
  },
  skills: ["run-to-first"],
  quiz: [
    {
      id: SECOND_FIXTURE_LESSON.quizId,
      prompt: "You hit the ball. Where do you run?",
      choices: ["First base", "Third base"],
      answer: SECOND_FIXTURE_LESSON.correctAnswer,
      feedback: { correct: "Yes, run to first.", wrong: "Try again: first base." },
      skill: "run-to-first",
    },
  ],
  transcript: [{ who: "Coach", text: "Drop the bat and run to first." }],
} as const;

const FIXTURE_CATALOG = {
  schema: REEL_CATALOG_CONTRACT,
  episodes: [
    {
      slug: FIXTURE_EPISODE.episode.slug,
      number: FIXTURE_EPISODE.episode.number,
      title: FIXTURE_EPISODE.episode.title,
      manifest: FIXTURE_MANIFEST_URL,
    },
    {
      slug: SECOND_FIXTURE_EPISODE.episode.slug,
      number: SECOND_FIXTURE_EPISODE.episode.number,
      title: SECOND_FIXTURE_EPISODE.episode.title,
      manifest: SECOND_FIXTURE_MANIFEST_URL,
    },
  ],
} as const;

export const FIXTURE_JSON: Readonly<Record<string, unknown>> = {
  [REEL_CATALOG_URL]: FIXTURE_CATALOG,
  [FIXTURE_MANIFEST_URL]: FIXTURE_EPISODE,
  [SECOND_FIXTURE_MANIFEST_URL]: SECOND_FIXTURE_EPISODE,
};

export interface FixtureMedia {
  readonly contentType: string;
  readonly body: () => Uint8Array<ArrayBuffer>;
}

export const FIXTURE_MEDIA: Readonly<Record<string, FixtureMedia>> = {
  [FIXTURE_POSTER_URL]: {
    contentType: "image/png",
    body: () => new Uint8Array(readFileSync(FIXTURE_POSTER_FILE)),
  },
  [FIXTURE_VIDEO_URL]: {
    contentType: "video/webm",
    body: () => new Uint8Array(readFileSync(FIXTURE_VIDEO_FILE)),
  },
  [FIXTURE_CAPTIONS_URL]: {
    contentType: "text/vtt",
    body: () => new TextEncoder().encode(FIXTURE_CAPTIONS_VTT),
  },
};

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export function isLoopback(url: string): boolean {
  let hostname: string;
  try {
    hostname = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  return LOOPBACK_HOSTS.has(hostname) || hostname.endsWith(".localhost");
}
