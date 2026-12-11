import { readFileSync } from "node:fs";
import { join } from "node:path";

import { createApp } from "@lesto/kernel";
import type { App } from "@lesto/kernel";
import { openSqlite } from "@lesto/runtime";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { staticLessonCatalog } from "../app/lessons/catalog";
import type { CatalogEpisode } from "../app/lessons/catalog";
import {
  lessonCaptionsPath,
  lessonPosterPath,
  lessonVideoPath,
} from "../app/lessons/lesson-media-paths";
import type { MediaFetch } from "../app/lessons/lesson-media";
import { parseReelEpisode } from "../app/lessons/reel-contract";
import { createApplication } from "../app/lib/server/composition";
import { identityServices } from "../app/lib/server/identity";
import { aesGcmInvitationPayloadCipher } from "../app/lib/server/invitation-sends";
import { devInviteDeliverer } from "../app/lib/server/invite-delivery";

process.env.LESTO_DB = ":memory:";
process.env.SNACKDAY_DEV_SIGN_IN = "true";

const contractDirectory = join(import.meta.dirname, "../../../contracts/reel-episode-v0");

function vendoredEpisode(
  name: string,
): CatalogEpisode & { media: NonNullable<CatalogEpisode["media"]> } {
  const parsed = parseReelEpisode(JSON.parse(readFileSync(join(contractDirectory, name), "utf8")));
  if (!parsed.ok) throw new Error(`Vendored manifest ${name} must parse.`);
  return { lesson: parsed.value, quizSkills: parsed.quizSkills, media: parsed.media };
}

const strikeOut = vendoredEpisode("its-ok-to-strike-out.v1.episode.json");
const OFF_ORIGIN_VIDEO = "https://video.example.com/strike-out.mp4";
const offOrigin: CatalogEpisode = {
  lesson: { ...strikeOut.lesson, slug: "off-origin-episode", number: 9 },
  media: { ...strikeOut.media, video: OFF_ORIGIN_VIDEO },
};
const VIDEO_URL = strikeOut.media.video;
const CAPTIONS_URL = strikeOut.media.captions[0]?.url ?? "";
const VIDEO_BYTES = new Uint8Array(Array.from({ length: 32 }, (_, index) => index));
const CAPTIONS_TEXT = "WEBVTT\n\n1\n00:00:00.000 --> 00:00:01.000\nHi!\n";
const POSTER_URL = strikeOut.lesson.posterUrl;
const POSTER_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);

interface Recorded {
  readonly url: string;
  readonly init: RequestInit;
}

let calls: Recorded[] = [];
let upstream: (url: string, init: RequestInit) => Promise<Response>;

function defaultUpstream(url: string, init: RequestInit): Promise<Response> {
  if (url === POSTER_URL) {
    return Promise.resolve(
      new Response(POSTER_BYTES, {
        headers: { "content-type": "image/jpeg", "content-length": String(POSTER_BYTES.length) },
      }),
    );
  }
  if (url === CAPTIONS_URL) {
    return Promise.resolve(
      new Response(CAPTIONS_TEXT, { headers: { "content-type": "text/vtt" } }),
    );
  }
  const range = new Headers(init.headers).get("range");
  if (range === "bytes=0-9") {
    return Promise.resolve(
      new Response(VIDEO_BYTES.slice(0, 10), {
        status: 206,
        headers: {
          "content-type": "video/mp4",
          "content-length": "10",
          "content-range": `bytes 0-9/${VIDEO_BYTES.length}`,
          etag: '"upstream"',
          "set-cookie": "upstream=1",
        },
      }),
    );
  }
  return Promise.resolve(
    new Response(VIDEO_BYTES, {
      headers: {
        "content-type": "video/mp4",
        "content-length": String(VIDEO_BYTES.length),
        "accept-ranges": "bytes",
      },
    }),
  );
}

const fetchMedia: MediaFetch = (url, init) => {
  calls.push({ url, init });
  return upstream(url, init);
};

const sameOrigin = { "sec-fetch-site": "same-origin" };

let app: App;

beforeAll(async () => {
  const { db: sql } = await openSqlite(":memory:");
  const clock = () => Date.UTC(2026, 9, 26, 12);
  const { db, sessions } = await identityServices(sql, { mode: "development", clock });
  const { config } = createApplication({
    sql,
    db,
    sessions,
    mode: "development",
    clock,
    developmentSignIn: true,
    inviteDelivery: devInviteDeliverer(),
    invitationCipher: aesGcmInvitationPayloadCipher(new Uint8Array(32).fill(7)),
    lessons: {
      enabled: true,
      catalog: staticLessonCatalog([strikeOut, offOrigin]),
      mediaFetch: fetchMedia,
    },
  });
  app = await createApp(config);
});

beforeEach(() => {
  calls = [];
  upstream = defaultUpstream;
});

function header(response: { headers: Record<string, string | string[]> }, name: string): string {
  const value = Object.entries(response.headers).find(([key]) => key.toLowerCase() === name)?.[1];
  return Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
}

async function bodyBytes(response: { body: unknown }): Promise<Uint8Array> {
  const body = response.body;
  if (typeof body === "string") return new TextEncoder().encode(body);
  return new Uint8Array(await new Response(body as ReadableStream | Uint8Array).arrayBuffer());
}

async function signIn(persona?: "second-adult"): Promise<string> {
  const response = await app.handle("POST", "/api/dev/sign-in", {
    headers: sameOrigin,
    ...(persona === undefined ? {} : { body: { persona } }),
  });
  expect(response.status).toBe(200);
  return header(response, "set-cookie").split(";", 1)[0] ?? "";
}

async function ownedTeam(cookie: string): Promise<string> {
  const team = await app.handle("POST", "/api/teams", {
    headers: { ...sameOrigin, cookie },
    body: { name: "Media Mudcats" },
  });
  expect(team.status).toBe(201);
  return (JSON.parse(team.body) as { team: { id: string } }).team.id;
}

function get(path: string, headers: Record<string, string>) {
  return app.handle("GET", path, { headers });
}

describe("same-origin lesson media routes", () => {
  it("streams the manifest video with the Range request and passes the range headers through", async () => {
    const cookie = await signIn();
    const teamId = await ownedTeam(cookie);

    const partial = await get(lessonVideoPath(teamId, strikeOut.lesson), {
      cookie,
      range: "bytes=0-9",
    });
    expect(partial.status).toBe(206);
    expect(header(partial, "content-type")).toBe("video/mp4");
    expect(header(partial, "content-length")).toBe("10");
    expect(header(partial, "content-range")).toBe(`bytes 0-9/${VIDEO_BYTES.length}`);
    expect(header(partial, "accept-ranges")).toBe("bytes");
    expect(header(partial, "cache-control")).toBe("private, max-age=3600");
    expect(header(partial, "set-cookie")).toBe("");
    expect(header(partial, "etag")).toBe("");
    expect([...(await bodyBytes(partial))]).toEqual(Array.from(VIDEO_BYTES.subarray(0, 10)));

    const [call] = calls;
    expect(calls).toHaveLength(1);
    expect(call?.url).toBe(VIDEO_URL);
    expect(call?.init.redirect).toBe("error");
    expect(new Headers(call?.init.headers).get("range")).toBe("bytes=0-9");
    expect(new Headers(call?.init.headers).get("cookie")).toBeNull();

    const whole = await get(lessonVideoPath(teamId, strikeOut.lesson), { cookie });
    expect(whole.status).toBe(200);
    expect([...(await bodyBytes(whole))]).toEqual([...VIDEO_BYTES]);
  });

  it("forwards only a single byte range", async () => {
    const cookie = await signIn();
    const teamId = await ownedTeam(cookie);
    const response = await get(lessonVideoPath(teamId, strikeOut.lesson), {
      cookie,
      range: "bytes=0-1, 4-9",
    });
    expect(response.status).toBe(200);
    expect(new Headers(calls[0]?.init.headers).get("range")).toBeNull();
  });

  it("serves the manifest captions as WebVTT and refuses a language the manifest does not list", async () => {
    const cookie = await signIn();
    const teamId = await ownedTeam(cookie);
    const lang = strikeOut.media.captions[0]?.lang ?? "en";

    const captions = await get(lessonCaptionsPath(teamId, strikeOut.lesson, lang), { cookie });
    expect(captions.status).toBe(200);
    expect(header(captions, "content-type")).toBe("text/vtt; charset=utf-8");
    expect(new TextDecoder().decode(await bodyBytes(captions))).toBe(CAPTIONS_TEXT);
    expect(calls.map((call) => call.url)).toEqual([CAPTIONS_URL]);

    const unknown = await get(lessonCaptionsPath(teamId, strikeOut.lesson, "xx"), { cookie });
    expect(unknown.status).toBe(404);
    expect(calls).toHaveLength(1);
  });

  it("serves the manifest poster as an image from the same origin", async () => {
    const cookie = await signIn();
    const teamId = await ownedTeam(cookie);

    const poster = await get(lessonPosterPath(teamId, strikeOut.lesson), { cookie });
    expect(poster.status).toBe(200);
    expect(header(poster, "content-type")).toBe("image/jpeg");
    expect(header(poster, "cross-origin-resource-policy")).toBe("same-origin");
    expect([...(await bodyBytes(poster))]).toEqual([...POSTER_BYTES]);
    expect(calls.map((call) => call.url)).toEqual([POSTER_URL]);
  });

  it("refuses a signed-out request with 401 and never fetches upstream", async () => {
    const cookie = await signIn();
    const teamId = await ownedTeam(cookie);
    const response = await get(lessonVideoPath(teamId, strikeOut.lesson), {});
    expect(response.status).toBe(401);
    expect(JSON.parse(String(response.body))).toEqual({ error: "authentication required" });
    expect(calls).toEqual([]);
  });

  it("refuses an adult with no access to the team (404) and never fetches upstream", async () => {
    const ownerCookie = await signIn();
    const teamId = await ownedTeam(ownerCookie);
    const strangerCookie = await signIn("second-adult");
    const response = await get(lessonVideoPath(teamId, strikeOut.lesson), {
      cookie: strangerCookie,
    });
    expect(response.status).toBe(404);
    expect(calls).toEqual([]);
  });

  it("refuses an episode outside the team's path or the catalog, and a manifest URL off the media origin, with 404 and no upstream fetch", async () => {
    const cookie = await signIn();
    const teamId = await ownedTeam(cookie);
    for (const path of [
      lessonVideoPath(teamId, { seriesId: strikeOut.lesson.seriesId, slug: "not-an-episode" }),
      lessonVideoPath(teamId, { seriesId: "other-series", slug: strikeOut.lesson.slug }),
      lessonVideoPath(teamId, offOrigin.lesson),
      `/media/lessons/${teamId}/${strikeOut.lesson.seriesId}/${strikeOut.lesson.slug}/thumbnail`,
    ]) {
      const response = await get(path, { cookie });
      expect(`${path}: ${response.status}`).toBe(`${path}: 404`);
    }
    expect(calls).toEqual([]);
  });

  it("answers 502 when the upstream is not a video, not WebVTT, or fails", async () => {
    const cookie = await signIn();
    const teamId = await ownedTeam(cookie);
    const lang = strikeOut.media.captions[0]?.lang ?? "en";

    upstream = () =>
      Promise.resolve(new Response("<html>", { headers: { "content-type": "text/html" } }));
    expect((await get(lessonVideoPath(teamId, strikeOut.lesson), { cookie })).status).toBe(502);
    expect((await get(lessonCaptionsPath(teamId, strikeOut.lesson, lang), { cookie })).status).toBe(
      502,
    );

    upstream = () => Promise.resolve(new Response("gone", { status: 404 }));
    expect((await get(lessonVideoPath(teamId, strikeOut.lesson), { cookie })).status).toBe(502);

    upstream = () => Promise.reject(new TypeError("network down"));
    expect((await get(lessonVideoPath(teamId, strikeOut.lesson), { cookie })).status).toBe(502);
  });
});
