import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { d1ToSqlDatabase } from "@lesto/cloudflare";
import type { D1Database } from "@lesto/cloudflare";
import type { SqlDatabase } from "@lesto/db";
import { createTestHarness, unstable_readConfig } from "wrangler";
import type { TestHarness } from "wrangler";

import { applicationMigrations } from "../app/lib/server/composition";
import { VERIFIED_SESSION_COOKIE } from "../app/lib/server/identity";
import { migrateWorkerDatabase } from "../edge/migrate";
import { RATE_LIMITED } from "../edge/rate-limit";
import { MAIN_FALLBACK_POLICY, MAIN_SEEDED_HOST_POLICIES } from "../test/support/frozen-csp";
import { GUARD_PROOF_MEMBERSHIP_ID, TEST_VARS } from "../test/support/worker-vars";

const WEB_ROOT = fileURLToPath(new URL("../", import.meta.url));
const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const CONFIG_PATH = "./wrangler.jsonc";
const GUARD_PROOF_ENTRY = fileURLToPath(
  new URL("../test/worker/guard-proof-worker.ts", import.meta.url),
);
const SEED_FILES = ["seed/001_people.sql", "seed/002_teams.sql"];
const UNKNOWN_HOST = "unknown-tenant.example.test";
const COACH_HOST = "dimasciobaseball.com";
const SNACKDAY_HOST = "snackday.app";
const FALCONS_TEAM = "team_seed_falcons";
const FALCONS_SEASON = "season_seed_falcons";
const CO_COACH_ACCOUNT = "account_seed_co_coach";
const BOOKING_POSTS_PER_PERIOD = 1;
const SEE_OTHER = 303;
const CREATED = 201;
const NOT_FOUND = 404;
const MS_PER_DAY = 86_400_000;
const SESSION_TTL_MS = 3_600_000;
const EVENT_TABLES = ["event_series", "event_occurrences", "duty_slots", "event_creation_receipts"];
const { SNACKDAY_INVITATION_OUTBOX_KEY: invitationKey, ...plainVars } = TEST_VARS;

type ProofResponse = Awaited<ReturnType<TestHarness["fetch"]>>;

interface ProofEnv {
  readonly DB: D1Database;
}

interface Check {
  readonly name: string;
  readonly pass: boolean;
  readonly detail: string;
}

const checks: Check[] = [];

function check(name: string, pass: boolean, detail: string): void {
  checks.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}  (${detail})`);
}

async function databaseOf(harness: TestHarness): Promise<SqlDatabase> {
  const env = await harness.getWorker<ProofEnv>().getEnv();
  return d1ToSqlDatabase(env.DB);
}

async function migrateAndSeed(sql: SqlDatabase): Promise<readonly string[]> {
  const applied = await migrateWorkerDatabase(sql);
  for (const file of SEED_FILES) {
    const source = await readFile(`${REPO_ROOT}${file}`, "utf8");
    for (const statement of source.split(/;\s*\n/u).map((part) => part.trim())) {
      if (statement !== "") await sql.exec(statement);
    }
  }
  return applied;
}

async function count(sql: SqlDatabase, from: string, params: unknown[] = []): Promise<number> {
  const row = (await sql.prepare(`SELECT COUNT(*) AS n FROM ${from}`).get(params)) as { n: number };
  return row.n;
}

/** A verified session row for an account, the way the session store writes one. */
async function signedInCookie(sql: SqlDatabase, accountId: string): Promise<string> {
  const token = randomUUID();
  const stored = createHash("sha256").update(`snackday:verified:v1:${token}`).digest("hex");
  await sql
    .prepare("INSERT INTO lesto_sessions (token, user_id, expires_at) VALUES (?, ?, ?)")
    .run([stored, accountId, Date.now() + SESSION_TTL_MS]);
  return `${VERIFIED_SESSION_COOKIE}=${token}`;
}

function get(harness: TestHarness, host: string, path: string): Promise<ProofResponse> {
  return harness.fetch(`https://${host}${path}`);
}

function bookingPost(harness: TestHarness, clientIp: string): Promise<ProofResponse> {
  return harness.fetch(`https://${COACH_HOST}/book`, {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "sec-fetch-site": "same-origin",
      "cf-connecting-ip": clientIp,
    },
    body: new URLSearchParams({
      parentName: "Proof Parent",
      parentEmail: "proof.parent@example.test",
      phone: "",
      playerAge: "9",
      lessonType: "private",
      city: "Irvine",
      preferredTimes: "Weekday evenings",
      notes: "",
      website: "",
    }).toString(),
  });
}

function createGame(harness: TestHarness, cookie: string): Promise<ProofResponse> {
  const startDate = new Date(Date.now() + 7 * MS_PER_DAY).toISOString().slice(0, 10);
  return harness.fetch(
    `https://${SNACKDAY_HOST}/api/teams/${FALCONS_TEAM}/seasons/${FALCONS_SEASON}/events`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "sec-fetch-site": "same-origin",
        cookie,
      },
      body: JSON.stringify({
        title: "Proof game",
        kind: "game",
        schedule: {
          timeZone: "America/Phoenix",
          localTime: "12:00",
          durationMinutes: 60,
          frequency: "once",
          startDate,
        },
        requestId: randomUUID(),
        snackDuty: { label: "Bring fruit" },
      }),
    },
  );
}

async function eventRows(sql: SqlDatabase): Promise<number[]> {
  return Promise.all(EVENT_TABLES.map((table) => count(sql, table)));
}

async function proveMainWorker(): Promise<void> {
  const harness = createTestHarness({
    root: WEB_ROOT,
    workers: [
      {
        configPath: CONFIG_PATH,
        vars: plainVars,
        secrets: { SNACKDAY_INVITATION_OUTBOX_KEY: invitationKey },
      },
    ],
  });
  try {
    await harness.listen();
    const sql = await databaseOf(harness);
    const applied = await migrateAndSeed(sql);
    check(
      "migrations apply to D1 through migrateWorkerDatabase",
      applied.length === applicationMigrations.length,
      `${applied.length} of ${applicationMigrations.length} applied`,
    );
    const again = await migrateWorkerDatabase(sql);
    check("a second migration run applies nothing", again.length === 0, `${again.length} applied`);

    const boot = await get(harness, SNACKDAY_HOST, "/");
    check(
      "boot: the Worker serves its first request",
      boot.status === 200,
      `status ${boot.status}`,
    );

    for (const [host, policy] of MAIN_SEEDED_HOST_POLICIES) {
      const home = await get(harness, host, "/");
      const body = await home.text();
      check(
        `${host} serves its home page with main's CSP`,
        home.status === 200 &&
          home.headers.get("content-security-policy") === policy &&
          body.includes("<html"),
        `status ${home.status}, csp ${home.headers.get("content-security-policy") === policy ? "byte-equal" : "DIFFERENT"}`,
      );
    }

    const unknown = await get(harness, UNKNOWN_HOST, "/");
    const unknownBody = await unknown.text();
    check(
      "an unknown host answers 404 before any app route",
      unknown.status === NOT_FOUND &&
        unknownBody === "Not Found" &&
        unknown.headers.get("content-security-policy") === MAIN_FALLBACK_POLICY,
      `status ${unknown.status}`,
    );
    const unknownAsset = await get(harness, UNKNOWN_HOST, "/styles.css");
    check(
      "an unknown host gets no asset either",
      unknownAsset.status === NOT_FOUND,
      `status ${unknownAsset.status}`,
    );

    const lessonRoute = await get(
      harness,
      SNACKDAY_HOST,
      `/api/teams/${FALCONS_TEAM}/lessons/current`,
    );
    check(
      "SNACKDAY_LESSONS registers the lesson route (401 signed out, not 404), with no catalog fetch",
      lessonRoute.status === 401,
      `status ${lessonRoute.status}`,
    );

    const font = await get(harness, COACH_HOST, "/fonts/inter-latin-wght-normal.woff2");
    check(
      "fonts come from the ASSETS binding with the host's CSP",
      font.status === 200 &&
        (await font.arrayBuffer()).byteLength > 0 &&
        font.headers.get("content-security-policy") === MAIN_SEEDED_HOST_POLICIES[1]?.[1],
      `status ${font.status}`,
    );

    const statuses: number[] = [];
    for (let attempt = 0; attempt <= BOOKING_POSTS_PER_PERIOD; attempt += 1) {
      const response = await bookingPost(harness, "203.0.113.7");
      statuses.push(response.status);
      if (attempt === BOOKING_POSTS_PER_PERIOD) {
        const body = await response.text();
        check(
          "POST /book answers today's 429 past the limit",
          response.status === RATE_LIMITED.status &&
            body === RATE_LIMITED.body &&
            response.headers.get("retry-after") !== null,
          `statuses ${statuses.join(",")}`,
        );
      } else {
        await response.body?.cancel();
      }
    }
    check(
      "every post within the limit from one client is accepted",
      statuses.slice(0, BOOKING_POSTS_PER_PERIOD).every((status) => status === SEE_OTHER),
      `statuses ${statuses.join(",")}`,
    );
    const otherClient = await bookingPost(harness, "203.0.113.8");
    await otherClient.body?.cancel();
    check(
      "another CF-Connecting-IP has its own bucket",
      otherClient.status === SEE_OTHER,
      `status ${otherClient.status}`,
    );
    const stored = await count(sql, "lesson_requests");
    check(
      "accepted posts store one lesson request each; the refused post stores none",
      stored === BOOKING_POSTS_PER_PERIOD + 1,
      `${stored} rows`,
    );

    const target = (await sql
      .prepare("SELECT id FROM lesson_requests ORDER BY created_at LIMIT 1")
      .get()) as { id: string };
    await sql
      .prepare(
        "UPDATE lesson_requests SET email_status = 'pending', email_attempts = 0, email_last_error = NULL, email_next_attempt_at = ? WHERE id = ?",
      )
      .run([new Date(Date.now() - MS_PER_DAY).toISOString(), target.id]);
    const outcome = await harness
      .getWorker()
      .scheduled({ cron: "* * * * *", scheduledTime: new Date() });
    const after = (await sql
      .prepare("SELECT email_status, email_attempts FROM lesson_requests WHERE id = ?")
      .get([target.id])) as { email_status: string; email_attempts: number };
    check(
      "the Cron handler runs retryPendingEmail and the pending row becomes sent",
      outcome.outcome === "ok" && after.email_status === "sent" && after.email_attempts === 1,
      `outcome ${outcome.outcome}, row ${after.email_status} after ${after.email_attempts} attempt`,
    );
  } finally {
    await harness.close();
  }
}

async function proveGuardedBatch(): Promise<void> {
  const base = unstable_readConfig({ config: `${WEB_ROOT}wrangler.jsonc` });
  const harness = createTestHarness({
    root: WEB_ROOT,
    workers: [
      {
        config: {
          name: "snackday-guard-proof",
          main: GUARD_PROOF_ENTRY,
          compatibility_date: base.compatibility_date,
          compatibility_flags: base.compatibility_flags,
          d1_databases: base.d1_databases,
          send_email: base.send_email,
          ratelimits: base.ratelimits,
          ...(base.assets === undefined ? {} : { assets: base.assets }),
          vars: TEST_VARS,
        },
      },
    ],
  });
  try {
    await harness.listen();
    const sql = await databaseOf(harness);
    await migrateAndSeed(sql);
    const cookie = await signedInCookie(sql, CO_COACH_ACCOUNT);

    const refused = await createGame(harness, cookie);
    const refusedBody = await refused.text();
    const role = (await sql
      .prepare("SELECT role FROM adult_memberships WHERE id = ?")
      .get([GUARD_PROOF_MEMBERSHIP_ID])) as { role: string };
    const rowsAfterRefusal = await eventRows(sql);
    check(
      "a coach downgraded before the guarded batch writes nothing on D1",
      refused.status === NOT_FOUND &&
        role.role === "adult" &&
        rowsAfterRefusal.every((rows) => rows === 0),
      `status ${refused.status} ${refusedBody}, ${EVENT_TABLES.map((table, index) => `${table}=${rowsAfterRefusal[index]}`).join(" ")}`,
    );

    await sql
      .prepare("UPDATE adult_memberships SET role = 'coach' WHERE id = ?")
      .run([GUARD_PROOF_MEMBERSHIP_ID]);
    const created = await createGame(harness, cookie);
    await created.body?.cancel();
    const rowsAfterCreate = await eventRows(sql);
    check(
      "control: the same coach, still a coach, creates the event in one batch",
      created.status === CREATED && rowsAfterCreate.every((rows) => rows === 1),
      `status ${created.status}, ${EVENT_TABLES.map((table, index) => `${table}=${rowsAfterCreate[index]}`).join(" ")}`,
    );
  } finally {
    await harness.close();
  }
}

await proveMainWorker();
await proveGuardedBatch();

const failed = checks.filter((entry) => !entry.pass);
console.log(`\nworker proof: ${checks.length - failed.length} of ${checks.length} checks pass`);
if (failed.length > 0) process.exit(1);
