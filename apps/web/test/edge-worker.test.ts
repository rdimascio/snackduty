import { createHash, randomUUID } from "node:crypto";

import type { SqlDatabase } from "@lesto/db";
import type { Lesson } from "@snackday/domain";
import { afterAll, describe, expect, it } from "vitest";
import { unstable_readConfig } from "wrangler";

import { BALLPLAYER_NOTICE_TITLE } from "../app/ballplayer/notice-page";
import { applySeed } from "../app/dev/seed-database";
import { SEED_PERSONAS } from "../app/dev/seed-personas";
import { staticLessonCatalog } from "../app/lessons/catalog";
import { VERIFIED_SESSION_COOKIE } from "../app/lib/server/identity";
import { REEL_MEDIA_ORIGIN } from "../app/server/content-security-policy";
import { WorkerConfigurationError, workerConfiguration } from "../edge/config";
import type { WorkerEnv } from "../edge/config";
import { staleEdgeModules } from "../edge/manifest-source";
import { RATE_LIMIT_PERIOD_SECONDS, RATE_LIMITED } from "../edge/rate-limit";
import { MISSING_ASSETS, openEdgeFixture } from "./support/edge-worker";
import type { EdgeFixture } from "./support/edge-worker";
import {
  MAIN_BALLPLAYER_POLICY,
  MAIN_COACH_POLICY,
  MAIN_FALLBACK_POLICY,
} from "./support/frozen-csp";
import { TEST_VARS } from "./support/worker-vars";

const committedConfig = unstable_readConfig({
  config: new URL("../wrangler.jsonc", import.meta.url).pathname,
});

const COACH_HOST = "dimasciobaseball.com";
const DATABASE_ONLY_HOST = "club.example.test";
const PLACEHOLDER_ADDRESS = "replace-before-deploy@example.invalid";
const CLIENT_IP = "203.0.113.9";
const BOOKING_POSTS_PER_PERIOD = 1;

/** Fails every `organization_hostnames` read while `failing` is true. */
function hostnameReadSwitch() {
  const state = { failing: true };
  const refused = () => Promise.reject(new Error("hostname read refused"));
  const wrapSql = (sql: SqlDatabase): SqlDatabase => ({
    ...(sql.dialect === undefined ? {} : { dialect: sql.dialect }),
    exec: (text) => sql.exec(text),
    prepare: (text) =>
      state.failing && text.includes("organization_hostnames")
        ? { run: refused, get: refused, all: refused }
        : sql.prepare(text),
    transaction: (fn) => sql.transaction(fn),
    batch: (statements) => sql.batch(statements),
  });
  return { state, wrapSql };
}

const fixtures: EdgeFixture[] = [];

async function edge(options: Parameters<typeof openEdgeFixture>[0] = {}): Promise<EdgeFixture> {
  const fixture = await openEdgeFixture(options);
  fixtures.push(fixture);
  return fixture;
}

afterAll(() => {
  for (const fixture of fixtures) fixture.close();
});

async function capturedErrors(run: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    await run();
  } finally {
    console.error = original;
  }
  return lines;
}

function bookingForm(): RequestInit {
  return {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "sec-fetch-site": "same-origin",
      "cf-connecting-ip": CLIENT_IP,
    },
    body: new URLSearchParams({
      parentName: "Pat Parent",
      parentEmail: "pat.parent@example.test",
      phone: "",
      playerAge: "9",
      lessonType: "private",
      city: "Irvine",
      preferredTimes: "Weekday evenings",
      notes: "",
      website: "",
    }).toString(),
  };
}

describe("Worker configuration", () => {
  const complete: WorkerEnv = {
    DB: { prepare: () => ({}) as never, batch: () => Promise.resolve([]) },
    ASSETS: MISSING_ASSETS,
    EMAIL: { send: () => Promise.resolve({ messageId: "m" }) },
    REQUEST_LIMITER: { limit: () => Promise.resolve({ success: true }) },
    BOOKING_LIMITER: { limit: () => Promise.resolve({ success: true }) },
    ...TEST_VARS,
  };

  it("reads every var and secret into one typed configuration", () => {
    const configuration = workerConfiguration(complete);

    expect(configuration.mode).toBe("production");
    expect(configuration.publicBaseUrl.href).toBe("https://snackday.app/");
    expect(configuration.emailFrom).toBe(TEST_VARS.SNACKDAY_EMAIL_FROM);
    expect(configuration.coachRequestTo).toBe(TEST_VARS.SNACKDAY_COACH_REQUEST_TO);
    expect(configuration.invitationKey.byteLength).toBe(32);
    expect(configuration.upstreamCredentialPathLoggingSafe).toBe(false);
  });

  it("names every missing or invalid entry and never a value", () => {
    const secret = "not-a-real-key";
    const env = {
      ...complete,
      EMAIL: undefined,
      SNACKDAY_EMAIL_FROM: undefined,
      SNACKDAY_PUBLIC_BASE_URL: "http://snackday.app/",
      SNACKDAY_INVITATION_OUTBOX_KEY: secret,
    } as unknown as WorkerEnv;

    let error: unknown;
    try {
      workerConfiguration(env);
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(WorkerConfigurationError);
    expect((error as WorkerConfigurationError).names).toEqual([
      "EMAIL",
      "SNACKDAY_PUBLIC_BASE_URL",
      "SNACKDAY_EMAIL_FROM",
      "SNACKDAY_INVITATION_OUTBOX_KEY",
    ]);
    expect((error as Error).message).not.toContain(secret);
  });

  it("refuses .invalid placeholder addresses, so a deploy that skips step 2 fails boot", () => {
    const env: WorkerEnv = {
      ...complete,
      SNACKDAY_EMAIL_FROM: PLACEHOLDER_ADDRESS,
      SNACKDAY_COACH_REQUEST_TO: PLACEHOLDER_ADDRESS.toUpperCase(),
    };

    expect(() => workerConfiguration(env)).toThrow(WorkerConfigurationError);
    try {
      workerConfiguration(env);
    } catch (error) {
      expect((error as WorkerConfigurationError).names).toEqual([
        "SNACKDAY_EMAIL_FROM",
        "SNACKDAY_COACH_REQUEST_TO",
      ]);
    }
  });

  it("answers 503 and logs only the code and names when boot fails", async () => {
    const fixture = await edge({ env: { SNACKDAY_INVITATION_OUTBOX_KEY: "short" } });
    let status = 0;
    const lines = await capturedErrors(async () => {
      status = (await fixture.fetch("snackday.app", "/")).status;
    });

    expect(status).toBe(503);
    expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([
      {
        level: "error",
        event: "worker.boot_failed",
        code: "WORKER_CONFIGURATION_INVALID",
        names: ["SNACKDAY_INVITATION_OUTBOX_KEY"],
      },
    ]);
  });
});

describe("the Worker front door", () => {
  it("answers an unknown host 404 without asking the assets binding", async () => {
    let assetReads = 0;
    const fixture = await edge({
      assets: {
        fetch: () => {
          assetReads += 1;
          return Promise.resolve(new Response("asset"));
        },
      },
    });

    const response = await fixture.fetch("unknown-tenant.example.test", "/client.js");

    expect(response.status).toBe(404);
    expect(await response.text()).toBe("Not Found");
    expect(assetReads).toBe(0);
  });

  it("serves a pending hostname as unknown", async () => {
    const fixture = await edge();
    await fixture.sql
      .prepare("UPDATE organization_hostnames SET status = 'pending' WHERE hostname = ?")
      .run(["www.ballplayer.co"]);

    expect((await fixture.fetch("www.ballplayer.co", "/")).status).toBe(404);
    expect((await fixture.fetch("ballplayer.co", "/")).status).toBe(200);
  });

  it("answers 503, not 404, for a database-only host while the hostname read fails", async () => {
    const reads = hostnameReadSwitch();
    const fixture = await edge({ wrapSql: reads.wrapSql });
    await fixture.sql
      .prepare(
        "INSERT INTO organization_hostnames (hostname, organization_id, kind, status, cf_custom_hostname_id, is_primary, created_at, updated_at) VALUES (?, 'org_snackday', 'custom', 'active', NULL, 0, ?, ?)",
      )
      .run([DATABASE_ONLY_HOST, new Date(0).toISOString(), new Date(0).toISOString()]);
    let response = new Response();
    const lines = await capturedErrors(async () => {
      response = await fixture.fetch(DATABASE_ONLY_HOST, "/");
    });

    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("30");
    expect(response.headers.get("content-security-policy")).toBe(MAIN_FALLBACK_POLICY);
    expect(lines).toEqual([JSON.stringify({ level: "error", event: "tenant.resolve_failed" })]);

    reads.state.failing = false;
    expect((await fixture.fetch(DATABASE_ONLY_HOST, "/")).status).toBe(200);
  });

  it("still serves a seeded host from the static map when the hostname read fails", async () => {
    const fixture = await edge({ wrapSql: hostnameReadSwitch().wrapSql });
    let response = new Response();
    await capturedErrors(async () => {
      response = await fixture.fetch(COACH_HOST, "/");
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toBe(MAIN_COACH_POLICY);
  });
});

const LESSON_TITLE = "Edge Ready Position";

const EDGE_LESSON: Lesson = {
  seriesId: "edge-series",
  seriesTitle: "Edge Series",
  slug: "edge-ready-position",
  number: 1,
  title: LESSON_TITLE,
  ages: { min: 2, max: 18 },
  pageUrl: "https://learn.dimasciobaseball.com/episodes/edge-ready-position/",
  posterUrl: `${REEL_MEDIA_ORIGIN}/episodes/edge-ready-position/v1/poster.jpg`,
  durationSeconds: 60,
  quiz: [
    {
      id: "edge-ready-check",
      prompt: "Where are your hands?",
      choices: ["On your hips", "Out in front"],
      answer: 1,
      feedback: { correct: "Yes.", wrong: "Try again." },
    },
  ],
};

async function seededParentCookie(fixture: EdgeFixture): Promise<string> {
  await applySeed(fixture.sql);
  const token = randomUUID();
  const stored = createHash("sha256").update(`snackday:verified:v1:${token}`).digest("hex");
  await fixture.sql
    .prepare("INSERT INTO lesto_sessions (token, user_id, expires_at) VALUES (?, ?, ?)")
    .run([stored, persona("parent").accountId, Date.now() + 3_600_000]);
  return `${VERIFIED_SESSION_COOKIE}=${token}`;
}

function persona(key: string) {
  const found = SEED_PERSONAS.find((entry) => entry.key === key);
  if (found === undefined) throw new Error(`No seeded persona ${key}.`);
  return found;
}

describe("lessons on the Worker", () => {
  it("reads SNACKDAY_LESSONS as an explicit switch and refuses any other value", () => {
    const base = {
      DB: { prepare: () => ({}) as never, batch: () => Promise.resolve([]) },
      ASSETS: MISSING_ASSETS,
      EMAIL: { send: () => Promise.resolve({ messageId: "m" }) },
      REQUEST_LIMITER: { limit: () => Promise.resolve({ success: true }) },
      BOOKING_LIMITER: { limit: () => Promise.resolve({ success: true }) },
      ...TEST_VARS,
    } satisfies WorkerEnv;

    expect(workerConfiguration(base).lessons).toBe(true);
    expect(workerConfiguration({ ...base, SNACKDAY_LESSONS: "false" }).lessons).toBe(false);
    expect(workerConfiguration({ ...base, SNACKDAY_LESSONS: undefined }).lessons).toBe(false);
    expect(() => workerConfiguration({ ...base, SNACKDAY_LESSONS: "yes" })).toThrow(
      WorkerConfigurationError,
    );
    expect(committedConfig.vars["SNACKDAY_LESSONS"]).toBe("true");
  });

  it("shows a signed-in guardian the lesson path on /app and registers the lesson route", async () => {
    const fixture = await edge({ lessonCatalog: staticLessonCatalog([EDGE_LESSON]) });
    const cookie = await seededParentCookie(fixture);

    const page = await fixture.fetch("snackday.app", "/app", { headers: { cookie } });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('aria-label="Lessons"');
    expect(html).toContain(LESSON_TITLE);
    expect(html).not.toContain(EDGE_LESSON.quiz[0]?.feedback.correct);

    const anonymous = await fixture.fetch(
      "snackday.app",
      "/api/teams/team_seed_falcons/lessons/current",
    );
    expect(anonymous.status).toBe(401);
  });

  it("serves no lesson card and no lesson route when SNACKDAY_LESSONS is false", async () => {
    const fixture = await edge({
      env: { SNACKDAY_LESSONS: "false" },
      lessonCatalog: staticLessonCatalog([EDGE_LESSON]),
    });
    const cookie = await seededParentCookie(fixture);

    const page = await fixture.fetch("snackday.app", "/app", { headers: { cookie } });
    expect(page.status).toBe(200);
    expect(await page.text()).not.toContain('aria-label="Lessons"');
    const route = await fixture.fetch(
      "snackday.app",
      "/api/teams/team_seed_falcons/lessons/current",
      {
        headers: { cookie },
      },
    );
    expect(route.status).toBe(404);
  });
});

describe("the retired Ballplayer host on the Worker", () => {
  it("serves the notice with a link to sign-in on the configured Snackday origin", async () => {
    const fixture = await edge();

    const response = await fixture.fetch("ballplayer.co", "/", { redirect: "manual" });
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toBe(MAIN_BALLPLAYER_POLICY);
    expect(response.headers.get("location")).toBeNull();
    expect(html).toContain(`>${BALLPLAYER_NOTICE_TITLE}</h1>`);
    expect(html).toContain(
      `href="${new URL("/sign-in", TEST_VARS.SNACKDAY_PUBLIC_BASE_URL).href}"`,
    );
    expect(html).not.toMatch(/<script\b/iu);
  });

  it("answers a signed-in parent's /app and card API on the Ballplayer host with the plain 404", async () => {
    const fixture = await edge({ lessonCatalog: staticLessonCatalog([EDGE_LESSON]) });
    const cookie = await seededParentCookie(fixture);

    for (const path of [
      "/app",
      "/api/teams",
      "/api/teams/team_seed_falcons/lessons/current",
      "/dev/sign-in",
    ]) {
      const response = await fixture.fetch("ballplayer.co", path, { headers: { cookie } });
      expect({ path, status: response.status, body: await response.text() }).toEqual({
        path,
        status: 404,
        body: "Not Found",
      });
      expect(response.headers.get("content-security-policy")).toBe(MAIN_BALLPLAYER_POLICY);
    }
  });
});

describe("POST /book on the Worker", () => {
  it("keys the booking limit on CF-Connecting-IP and answers today's 429 past the limit", async () => {
    const fixture = await edge({ bookingLimit: BOOKING_POSTS_PER_PERIOD });
    const statuses: number[] = [];
    for (let attempt = 0; attempt <= BOOKING_POSTS_PER_PERIOD; attempt += 1) {
      statuses.push((await fixture.fetch(COACH_HOST, "/book", bookingForm())).status);
    }
    const refused = await fixture.fetch(COACH_HOST, "/book", bookingForm());

    expect(statuses).toEqual([...Array.from({ length: BOOKING_POSTS_PER_PERIOD }, () => 303), 429]);
    expect(refused.status).toBe(RATE_LIMITED.status);
    expect(await refused.text()).toBe("Too Many Requests");
    expect(refused.headers.get("retry-after")).toBe(String(RATE_LIMIT_PERIOD_SECONDS));
    expect(fixture.bookingLimiter.keys()).toEqual([`coach-booking:${CLIENT_IP}`]);
    const row = (await fixture.sql.prepare("SELECT COUNT(*) AS n FROM lesson_requests").get()) as {
      n: number;
    };
    expect(row.n).toBe(BOOKING_POSTS_PER_PERIOD);
  });

  it("sends the email through ctx.waitUntil, and the Cron run retries a pending row", async () => {
    const fixture = await edge();
    const posted = await fixture.fetch(COACH_HOST, "/book", bookingForm());
    expect(posted.status).toBe(303);
    await fixture.settled();
    expect(fixture.sent).toHaveLength(1);
    expect(fixture.sent[0]).toEqual(
      expect.objectContaining({
        to: TEST_VARS.SNACKDAY_COACH_REQUEST_TO,
        from: TEST_VARS.SNACKDAY_EMAIL_FROM,
        replyTo: "pat.parent@example.test",
      }),
    );

    await fixture.sql
      .prepare(
        "UPDATE lesson_requests SET email_status = 'pending', email_attempts = 0, email_next_attempt_at = ?",
      )
      .run([new Date(Date.now() - 60_000).toISOString()]);
    const waiting: Promise<unknown>[] = [];
    await fixture.worker.scheduled({ cron: "* * * * *", scheduledTime: Date.now() }, fixture.env, {
      waitUntil: (work) => {
        waiting.push(work);
      },
    });
    await Promise.all(waiting);

    expect(waiting).toHaveLength(1);
    expect(fixture.sent).toHaveLength(2);
    expect(await fixture.sql.prepare("SELECT email_status FROM lesson_requests").get()).toEqual({
      email_status: "sent",
    });
  });
});

describe("wrangler.jsonc", () => {
  const config = committedConfig;

  it("declares every binding the Worker reads", () => {
    expect(config.d1_databases.map((entry) => entry.binding)).toEqual(["DB"]);
    expect(config.assets?.binding).toBe("ASSETS");
    expect(config.assets?.run_worker_first).toBe(true);
    expect(config.send_email.map((entry) => entry.name)).toEqual(["EMAIL"]);
    expect(config.ratelimits.map((entry) => entry.name)).toEqual([
      "REQUEST_LIMITER",
      "BOOKING_LIMITER",
    ]);
    expect(config.triggers.crons).toEqual(["* * * * *"]);
  });

  it("keeps the booking limit and every period equal to what the app answers", () => {
    const booking = config.ratelimits.find((entry) => entry.name === "BOOKING_LIMITER");

    expect(booking?.simple.limit).toBe(BOOKING_POSTS_PER_PERIOD);
    for (const entry of config.ratelimits) {
      expect(entry.simple.period).toBe(RATE_LIMIT_PERIOD_SECONDS);
    }
  });
});

describe("the bundled edge modules", () => {
  it("match app/routes and app/coach/articles (run `bun run edge:gen` after a change)", async () => {
    expect(await staleEdgeModules()).toEqual([]);
  });
});
