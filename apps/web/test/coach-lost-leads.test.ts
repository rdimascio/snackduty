import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";

import { lessonRequestSchema } from "../app/coach/booking-form";
import { recordingEmailTransport } from "../app/lib/server/email";
import type { EmailTransport } from "../app/lib/server/email";
import { MAX_EMAIL_ATTEMPTS } from "../app/lib/server/email-status";
import { openRuntimeApplication } from "../runtime";
import type { RuntimeApplication } from "../runtime";
import type { RuntimeConfiguration } from "../runtime/config";

const COACH_EMAIL = "coach@example.test";
const START = Date.parse("2026-11-22T18:00:00.000Z");
const HOUR_MS = 60 * 60_000;

const REQUEST = lessonRequestSchema.parse({
  parentName: "Pat Parent",
  parentEmail: "pat.parent@example.test",
  phone: "(555) 010-0199",
  playerAge: "9",
  lessonType: "small-group",
  city: "Irvine",
  preferredTimes: "Weekday evenings",
  notes: "Gate code 4412",
});

const PERSONAL_VALUES = [
  REQUEST.parentName,
  REQUEST.parentEmail,
  REQUEST.phone ?? "",
  REQUEST.city,
  REQUEST.preferredTimes,
  REQUEST.notes ?? "",
  COACH_EMAIL,
];

/** Every log call holds exactly one argument, and no argument holds a personal value. */
function loggedLines(calls: readonly (readonly unknown[])[]): string[] {
  for (const call of calls) {
    expect(call).toHaveLength(1);
    for (const argument of call) {
      const text = typeof argument === "string" ? argument : JSON.stringify(argument);
      for (const value of PERSONAL_VALUES) {
        expect({ text, leaked: text.includes(value) }).toEqual({ text, leaked: false });
      }
    }
  }
  return calls.map(([line]) => String(line));
}

const directories: string[] = [];

afterAll(async () => {
  await Promise.all(
    directories.map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function databasePath(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "snackday-coach-lost-leads-"));
  directories.push(directory);
  return join(directory, "runtime.db");
}

function configuration(path: string): RuntimeConfiguration {
  return {
    mode: "staging",
    databasePath: path,
    host: "127.0.0.1",
    port: 0,
    publicBaseUrl: new URL("https://staging.snackduty.test"),
    upstreamCredentialPathLoggingSafe: false,
    coachRequestTo: COACH_EMAIL,
  } as RuntimeConfiguration;
}

function boot(
  path: string,
  transport: EmailTransport,
  clock: () => number = () => START,
): Promise<RuntimeApplication> {
  return openRuntimeApplication(configuration(path), { clock, emailTransport: transport });
}

async function emailState(runtime: RuntimeApplication) {
  return runtime.sql
    .prepare("SELECT id, email_status, email_attempts, email_last_error FROM lesson_requests")
    .get();
}

function rejectingWith(code: string): EmailTransport {
  return {
    send: () => Promise.reject(Object.assign(new Error(`${COACH_EMAIL} refused`), { code })),
  };
}

describe("a lesson request whose email failed", () => {
  it("stays pending across a restart and the next runtime's retry sends it once", async () => {
    const path = await databasePath();
    const broken = await boot(path, rejectingWith("E_SENDER_NOT_VERIFIED"));
    try {
      await broken.lessonRequests.record(REQUEST);
      expect(await emailState(broken)).toMatchObject({
        email_status: "pending",
        email_attempts: 1,
        email_last_error: "E_SENDER_NOT_VERIFIED",
      });
    } finally {
      await broken.close();
    }

    const recorder = recordingEmailTransport();
    const fixed = await boot(path, recorder, () => START + HOUR_MS);
    try {
      expect(await fixed.lessonRequests.retryPendingEmail()).toEqual({
        claimed: 1,
        sent: 1,
        failed: 0,
      });
      expect(recorder.messages).toHaveLength(1);
      expect(recorder.messages[0]?.to).toBe(COACH_EMAIL);
      expect(await emailState(fixed)).toMatchObject({ email_status: "sent", email_attempts: 2 });
      expect((await fixed.lessonRequests.retryPendingEmail(START + 2 * HOUR_MS)).claimed).toBe(0);
    } finally {
      await fixed.close();
    }
  });

  it("stores a TypeError by name and never the message text", async () => {
    const runtime = await boot(await databasePath(), {
      send: () => Promise.reject(new TypeError(`bad address ${COACH_EMAIL}`)),
    });
    try {
      await runtime.lessonRequests.record(REQUEST);
      expect(await emailState(runtime)).toMatchObject({
        email_status: "pending",
        email_last_error: "TypeError",
      });
    } finally {
      await runtime.close();
    }
  });

  it(`is marked failed after ${MAX_EMAIL_ATTEMPTS} attempts, logged by id only, and kept`, async () => {
    let now = START;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const runtime = await boot(
      await databasePath(),
      rejectingWith("E_INTERNAL_SERVER_ERROR"),
      () => now,
    );
    try {
      const id = await runtime.lessonRequests.record(REQUEST);
      for (let attempt = 2; attempt <= MAX_EMAIL_ATTEMPTS; attempt += 1) {
        now += 2 * HOUR_MS;
        expect((await runtime.lessonRequests.retryPendingEmail()).claimed).toBe(1);
      }
      expect(await emailState(runtime)).toEqual({
        id,
        email_status: "failed",
        email_attempts: MAX_EMAIL_ATTEMPTS,
        email_last_error: "E_INTERNAL_SERVER_ERROR",
      });
      now += 2 * HOUR_MS;
      expect((await runtime.lessonRequests.retryPendingEmail()).claimed).toBe(0);

      const logged = loggedLines(errors.mock.calls);
      const failures = logged.filter((line) => line.includes("lesson_request.email_failed"));
      expect(failures).toHaveLength(1);
      expect(JSON.parse(failures[0] ?? "{}")).toEqual({
        level: "error",
        event: "lesson_request.email_failed",
        lesson_request_id: id,
      });
    } finally {
      await runtime.close();
      errors.mockRestore();
    }
  });

  it("fails a row left pending at the attempt cap without calling the transport", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    let calls = 0;
    const counting: EmailTransport = {
      send() {
        calls += 1;
        return Promise.resolve();
      },
    };
    const runtime = await boot(await databasePath(), counting, () => START);
    try {
      const at = new Date(START - HOUR_MS).toISOString();
      await runtime.sql
        .prepare(
          "INSERT INTO lesson_requests (id, parent_name, parent_email, player_age, lesson_type, city, preferred_times, created_at, email_status, email_attempts, email_next_attempt_at) VALUES ('lesson_request_capped', 'Pat Parent', 'pat.parent@example.test', 9, 'private', 'Irvine', 'Evenings', ?, 'pending', ?, ?)",
        )
        .run([at, MAX_EMAIL_ATTEMPTS, at]);

      expect(await runtime.lessonRequests.retryPendingEmail()).toEqual({
        claimed: 1,
        sent: 0,
        failed: 1,
      });

      expect(calls).toBe(0);
      expect(await emailState(runtime)).toMatchObject({
        email_status: "failed",
        email_attempts: MAX_EMAIL_ATTEMPTS,
      });
      expect(loggedLines(errors.mock.calls)).toEqual([
        JSON.stringify({
          level: "error",
          event: "lesson_request.email_failed",
          lesson_request_id: "lesson_request_capped",
        }),
      ]);
    } finally {
      await runtime.close();
      errors.mockRestore();
    }
  });

  it("sends once per attempt when two retry runs overlap", async () => {
    let now = START;
    let calls = 0;
    const failsOnce: EmailTransport = {
      send() {
        calls += 1;
        return calls === 1
          ? Promise.reject(Object.assign(new Error("down"), { code: "E_RATE_LIMIT_EXCEEDED" }))
          : Promise.resolve();
      },
    };
    const runtime = await boot(await databasePath(), failsOnce, () => now);
    try {
      await runtime.lessonRequests.record(REQUEST);
      now += HOUR_MS;
      const reports = await Promise.all([
        runtime.lessonRequests.retryPendingEmail(),
        runtime.lessonRequests.retryPendingEmail(),
      ]);

      expect(reports.map((report) => report.claimed).toSorted()).toEqual([0, 1]);
      expect(calls).toBe(2);
      expect(await emailState(runtime)).toMatchObject({ email_status: "sent", email_attempts: 2 });
    } finally {
      await runtime.close();
    }
  });
});
