import { createApp } from "@lesto/kernel";
import { openSqlite } from "@lesto/runtime";
import { lesto } from "@lesto/web";
import { describe, expect, it } from "vitest";

import { lessonRequestSchema } from "../app/coach/booking-form";
import { createLessonRequestOperations } from "../app/coach/lesson-requests";
import { cloudflareEmailTransport } from "../app/lib/server/cloudflare-email";
import type { CloudflareEmailMessage, SendEmailBinding } from "../app/lib/server/cloudflare-email";
import { applicationMigrations } from "../app/lib/server/composition";
import { emailInviteDeliverer } from "../app/lib/server/invite-email";
import { retryPendingEmail } from "../app/lib/server/scheduled-email";

process.env.LESTO_DB = ":memory:";
process.env.SNACKDAY_DEV_SIGN_IN = "true";

const START = Date.parse("2026-11-30T12:00:00.000Z");
const HOUR_MS = 60 * 60_000;
const COACH = "coach@example.test";
const SENDER = "team@mail.snackduty.test";

const REQUEST = lessonRequestSchema.parse({
  parentName: "Pat Parent",
  parentEmail: "pat.parent@example.test",
  phone: "",
  playerAge: "9",
  lessonType: "private",
  city: "Irvine",
  preferredTimes: "Weekday evenings",
  notes: "",
});

/** A stand-in for `env.EMAIL` that refuses the first `failures` sends with a service code. */
function fakeBinding(failures: number) {
  const sent: CloudflareEmailMessage[] = [];
  let calls = 0;
  const binding: SendEmailBinding = {
    send(message) {
      calls += 1;
      if (calls <= failures) {
        return Promise.reject(
          Object.assign(new Error("slow down"), { code: "E_RATE_LIMIT_EXCEEDED" }),
        );
      }
      sent.push(message);
      return Promise.resolve({ messageId: `message_${calls}` });
    },
  };
  return { binding, sent };
}

/** A stand-in for the Worker `ExecutionContext`. */
function executionContext() {
  const waiting: Promise<unknown>[] = [];
  return {
    waitUntil: (work: Promise<unknown>) => {
      waiting.push(work);
    },
    settled: () => Promise.all(waiting),
  };
}

describe("Worker email wiring", () => {
  it("sends a lesson request through ctx.waitUntil and the binding, and the scheduled run retries it", async () => {
    let now = START;
    const { db: sql } = await openSqlite(":memory:");
    await createApp({
      db: sql,
      app: lesto(),
      secure: false,
      migrations: [...applicationMigrations],
    });
    const { binding, sent } = fakeBinding(1);
    const ctx = executionContext();
    const lessonRequests = createLessonRequestOperations({
      sql,
      clock: () => now,
      delivery: { transport: cloudflareEmailTransport({ binding, from: SENDER }), to: COACH },
      afterResponse: ctx.waitUntil,
      onDeliveryError: () => {},
    });

    const id = await lessonRequests.record(REQUEST);
    await ctx.settled();
    expect(
      await sql.prepare("SELECT email_status, email_last_error FROM lesson_requests").get(),
    ).toEqual({ email_status: "pending", email_last_error: "E_RATE_LIMIT_EXCEEDED" });

    now += HOUR_MS;
    const report = await retryPendingEmail({ lessonRequests, invitationEmail: undefined }, now);

    expect(report.lessonRequests).toEqual({ claimed: 1, sent: 1, failed: 0 });
    expect(sent).toEqual([
      expect.objectContaining({
        to: COACH,
        from: SENDER,
        replyTo: REQUEST.parentEmail,
        subject: "New lesson request",
      }),
    ]);
    expect(await sql.prepare("SELECT id, email_status FROM lesson_requests").get()).toEqual({
      id,
      email_status: "sent",
    });
  });

  it("retries a pending invitation email through the binding from the scheduled run", async () => {
    let now = START;
    const { binding, sent } = fakeBinding(1);
    const application = await import("./support/application").then((module) =>
      module.testApplication(() => now, {
        inviteDelivery: emailInviteDeliverer({
          transport: cloudflareEmailTransport({ binding, from: SENDER }),
          publicBaseUrl: new URL("https://staging.snackduty.test"),
          recipientEmails: (recipient) =>
            Promise.resolve(recipient.kind === "verified_email" ? [recipient.email] : []),
        }),
      }),
    );
    const app = await createApp(application.default);
    const sameOrigin = { "sec-fetch-site": "same-origin" };
    const signedIn = await app.handle("POST", "/api/dev/sign-in", { headers: sameOrigin });
    const setCookie = Object.entries(signedIn.headers).find(
      ([name]) => name.toLowerCase() === "set-cookie",
    )?.[1];
    const cookie = String(Array.isArray(setCookie) ? setCookie[0] : setCookie).split(";", 1)[0];
    const team = await app.handle("POST", "/api/teams", {
      headers: { ...sameOrigin, cookie },
      body: { name: "Worker Falcons" },
    });
    const teamId = (JSON.parse(team.body) as { team: { id: string } }).team.id;
    const invited = await app.handle("POST", `/api/teams/${teamId}/invitations`, {
      headers: { ...sameOrigin, cookie },
      body: {
        invitedRole: "adult",
        inviteeLabel: "Helper",
        recipientBinding: { kind: "verified_email", email: "helper@example.test" },
      },
    });
    expect(invited.status).toBe(201);
    expect(sent).toHaveLength(0);

    now += HOUR_MS;
    const report = await retryPendingEmail(
      { lessonRequests: application.lessonRequests, invitationEmail: application.invitationEmail },
      now,
    );

    expect(report.invitations).toEqual({ claimed: 1, sent: 1, failed: 0 });
    expect(sent.map((message) => [message.to, message.from])).toEqual([
      ["helper@example.test", SENDER],
    ]);
  });
});
