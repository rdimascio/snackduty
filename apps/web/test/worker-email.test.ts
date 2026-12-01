import { createApp } from "@lesto/kernel";
import type { App } from "@lesto/kernel";
import { describe, expect, it } from "vitest";

import { lessonRequestSchema } from "../app/coach/booking-form";
import { cloudflareEmailTransport } from "../app/lib/server/cloudflare-email";
import type { CloudflareEmailMessage, SendEmailBinding } from "../app/lib/server/cloudflare-email";
import type { EmailTransport } from "../app/lib/server/email";
import type { AfterResponse } from "../app/lib/server/email-status";
import type { InviteDeliverer } from "../app/lib/server/invite-delivery";
import { emailInviteDeliverer } from "../app/lib/server/invite-email";
import { retryPendingEmail } from "../app/lib/server/scheduled-email";
import { testApplication } from "./support/application";

process.env.LESTO_DB = ":memory:";
process.env.SNACKDAY_DEV_SIGN_IN = "true";

const START = Date.parse("2026-11-30T12:00:00.000Z");
const HOUR_MS = 60 * 60_000;
const COACH = "coach@example.test";
const SENDER = "team@mail.snackduty.test";
const SHORT_TIMEOUT_MS = 20;
const sameOrigin = { "sec-fetch-site": "same-origin" };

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
  let finished = 0;
  const waitUntil: AfterResponse = (work) => {
    waiting.push(
      work.finally(() => {
        finished += 1;
      }),
    );
  };
  return {
    waitUntil,
    calls: () => waiting.length,
    finished: () => finished,
    settled: () => Promise.all(waiting),
  };
}

/** A send that waits until the test releases it; `never` keeps it waiting. */
function heldSend() {
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = 0;
  return { wait: () => ((started += 1), held), release, started: () => started };
}

function verifiedEmailDeliverer(transport: EmailTransport): InviteDeliverer {
  return emailInviteDeliverer({
    transport,
    publicBaseUrl: new URL("https://staging.snackduty.test"),
    recipientEmails: (recipient) =>
      Promise.resolve(recipient.kind === "verified_email" ? [recipient.email] : []),
  });
}

async function invite(app: App): Promise<{ status: number; id: string }> {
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
  const body = JSON.parse(invited.body) as { invitation?: { id: string } };
  return { status: invited.status, id: body.invitation?.id ?? "" };
}

describe("Worker email wiring", () => {
  it("sends a lesson request through ctx.waitUntil and the binding, and the scheduled run retries it", async () => {
    let now = START;
    const { binding, sent } = fakeBinding(1);
    const application = await testApplication(() => now, {
      lessonRequestDelivery: {
        transport: cloudflareEmailTransport({ binding, from: SENDER }),
        to: COACH,
      },
    });
    await createApp(application.default);
    const ctx = executionContext();
    const sql = application.default.db;

    const id = await application.lessonRequests.record(REQUEST, { afterResponse: ctx.waitUntil });
    expect(ctx.calls()).toBe(1);
    await ctx.settled();
    expect(
      await sql.prepare("SELECT email_status, email_last_error FROM lesson_requests").get(),
    ).toEqual({ email_status: "pending", email_last_error: "E_RATE_LIMIT_EXCEEDED" });

    now += HOUR_MS;
    const report = await retryPendingEmail(
      { lessonRequests: application.lessonRequests, invitationEmail: undefined },
      now,
    );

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
    const application = await testApplication(() => now, {
      inviteDelivery: verifiedEmailDeliverer(cloudflareEmailTransport({ binding, from: SENDER })),
    });
    const app = await createApp(application.default);
    expect((await invite(app)).status).toBe(201);
    expect(sent).toHaveLength(0);

    now += HOUR_MS;
    const report = await retryPendingEmail(
      { lessonRequests: application.lessonRequests, invitationEmail: application.invitationEmail },
      now,
    );

    expect(report.invitations).toEqual({ claimed: 1, sent: 1, failed: 0 });
    expect(sent.map((message) => [message.to, message.from])).toEqual([
      [["helper@example.test"], SENDER],
    ]);
  });

  it("hands each request's send to that request's waitUntil and answers before it settles", async () => {
    const ctx = executionContext();
    const invitationSend = heldSend();
    const lessonSend = heldSend();
    const application = await testApplication(() => START, {
      inviteDelivery: verifiedEmailDeliverer({ send: invitationSend.wait }),
      lessonRequestDelivery: { transport: { send: lessonSend.wait }, to: COACH },
      currentAfterResponse: () => ctx.waitUntil,
    });
    const app = await createApp(application.default);
    const sql = application.default.db;

    const invited = await invite(app);
    expect(invited.status).toBe(201);
    expect(ctx.calls()).toBe(1);

    const lessonRequestId = await application.lessonRequests.record(REQUEST, {
      afterResponse: ctx.waitUntil,
    });
    expect(ctx.calls()).toBe(2);
    expect(ctx.finished()).toBe(0);
    expect(
      await sql.prepare("SELECT email_status FROM invitations WHERE id = ?").get([invited.id]),
    ).toEqual({ email_status: "pending" });
    expect(
      await sql
        .prepare("SELECT email_status FROM lesson_requests WHERE id = ?")
        .get([lessonRequestId]),
    ).toEqual({ email_status: "pending" });

    invitationSend.release();
    lessonSend.release();
    await ctx.settled();
    expect(
      await sql.prepare("SELECT email_status FROM invitations WHERE id = ?").get([invited.id]),
    ).toEqual({ email_status: "sent" });
    expect(
      await sql
        .prepare("SELECT email_status FROM lesson_requests WHERE id = ?")
        .get([lessonRequestId]),
    ).toEqual({ email_status: "sent" });
  });

  it("answers after a short timeout when an inline send hangs, and leaves the row pending", async () => {
    const hung = heldSend();
    const application = await testApplication(() => START, {
      inviteDelivery: verifiedEmailDeliverer({ send: hung.wait }),
      lessonRequestDelivery: { transport: { send: hung.wait }, to: COACH },
      inlineSendTimeoutMs: SHORT_TIMEOUT_MS,
    });
    const app = await createApp(application.default);
    const sql = application.default.db;

    const invited = await invite(app);
    const lessonRequestId = await application.lessonRequests.record(REQUEST);

    expect(invited.status).toBe(201);
    expect(hung.started()).toBe(2);
    expect(
      await sql
        .prepare("SELECT email_status, email_attempts FROM invitations WHERE id = ?")
        .get([invited.id]),
    ).toEqual({ email_status: "pending", email_attempts: 1 });
    expect(
      await sql
        .prepare("SELECT email_status, email_attempts FROM lesson_requests WHERE id = ?")
        .get([lessonRequestId]),
    ).toEqual({ email_status: "pending", email_attempts: 1 });
    hung.release();
  }, 2_000);
});
