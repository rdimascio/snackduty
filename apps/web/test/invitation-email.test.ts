import { createApp } from "@lesto/kernel";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_EMAIL_ATTEMPTS } from "../app/lib/server/email-status";
import type { InviteDeliverer, InviteDelivery } from "../app/lib/server/invite-delivery";

process.env.LESTO_DB = ":memory:";
process.env.SNACKDAY_DEV_SIGN_IN = "true";

const START = Date.parse("2026-11-30T12:00:00.000Z");
const HOUR_MS = 60 * 60_000;
const RECIPIENT = "recipient@example.test";
const LABEL = "Maya's dad";
const TEAM_NAME = "Email Falcons";

let now = START;
let failure: Error | undefined;
const delivered: InviteDelivery[] = [];
const deliverer: InviteDeliverer = {
  deliver(delivery) {
    delivered.push(delivery);
    return failure === undefined ? Promise.resolve() : Promise.reject(failure);
  },
  currentLink: () => undefined,
};

const application = await import("./support/application").then((module) =>
  module.testApplication(() => now, { inviteDelivery: deliverer }),
);
const { default: config, invitationEmail } = application;
if (invitationEmail === undefined) throw new Error("Invitation email is not configured.");
const email = invitationEmail;
const app = await createApp(config);
const sameOrigin = { "sec-fetch-site": "same-origin" };

function failWith(code: string): Error {
  return Object.assign(new Error(`${RECIPIENT} could not be reached`), { code });
}

async function clearState() {
  now = START;
  failure = undefined;
  delivered.length = 0;
  await config.db.exec(
    "DELETE FROM invitation_sends; DELETE FROM adult_memberships; DELETE FROM invitations; DELETE FROM seasons; DELETE FROM teams; DELETE FROM lesto_sessions; DELETE FROM lesto_rate_limits; DELETE FROM accounts; DELETE FROM people;",
  );
}

beforeEach(clearState);
afterAll(clearState);

function header(response: { headers: Record<string, string | string[]> }, name: string): string {
  const value = Object.entries(response.headers).find(([key]) => key.toLowerCase() === name)?.[1];
  return Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
}

async function ownerWithTeam(): Promise<{ cookie: string; teamId: string }> {
  const signedIn = await app.handle("POST", "/api/dev/sign-in", { headers: sameOrigin });
  const cookie = header(signedIn, "set-cookie").split(";", 1)[0] ?? "";
  const team = await app.handle("POST", "/api/teams", {
    headers: { ...sameOrigin, cookie },
    body: { name: TEAM_NAME },
  });
  expect(team.status).toBe(201);
  return { cookie, teamId: (JSON.parse(team.body) as { team: { id: string } }).team.id };
}

async function invite(owner: { cookie: string; teamId: string }): Promise<string> {
  const response = await app.handle("POST", `/api/teams/${owner.teamId}/invitations`, {
    headers: { ...sameOrigin, cookie: owner.cookie },
    body: {
      invitedRole: "adult",
      inviteeLabel: LABEL,
      recipientBinding: { kind: "verified_email", email: RECIPIENT },
    },
  });
  expect(response.status).toBe(201);
  return (JSON.parse(response.body) as { invitation: { id: string } }).invitation.id;
}

function action(owner: { cookie: string; teamId: string }, id: string, verb: "resend" | "revoke") {
  return app.handle("POST", `/api/teams/${owner.teamId}/invitations/${id}/${verb}`, {
    headers: { ...sameOrigin, cookie: owner.cookie },
  });
}

interface EmailState {
  email_status: string;
  email_attempts: number;
  email_last_error: string | null;
  email_payload: string | null;
}

async function emailState(id: string): Promise<EmailState> {
  return (await config.db
    .prepare(
      "SELECT email_status, email_attempts, email_last_error, email_payload FROM invitations WHERE id = ?",
    )
    .get([id])) as EmailState;
}

async function sendCount(id: string): Promise<number> {
  return (
    await config.db.prepare("SELECT id FROM invitation_sends WHERE invitation_id = ?").all([id])
  ).length;
}

describe("invitation email on the invitation row", () => {
  it("sends once per create and once per resend, then clears the sealed payload", async () => {
    const owner = await ownerWithTeam();
    const id = await invite(owner);

    expect(delivered).toHaveLength(1);
    expect(await emailState(id)).toEqual({
      email_status: "sent",
      email_attempts: 1,
      email_last_error: null,
      email_payload: null,
    });

    expect((await action(owner, id, "resend")).status).toBe(200);
    expect(delivered).toHaveLength(2);
    expect(delivered[1]?.inviteUrl).not.toBe(delivered[0]?.inviteUrl);
    expect(await sendCount(id)).toBe(2);
    expect(await emailState(id)).toMatchObject({ email_status: "sent", email_attempts: 1 });
    expect((await email.retryPendingEmail(now + 24 * HOUR_MS)).claimed).toBe(0);
    expect(delivered).toHaveLength(2);
  });

  it("keeps a failed send pending with one attempt, the code only and a sealed payload", async () => {
    failure = failWith("E_RATE_LIMIT_EXCEEDED");
    const owner = await ownerWithTeam();
    const id = await invite(owner);

    const state = await emailState(id);
    expect(state).toMatchObject({
      email_status: "pending",
      email_attempts: 1,
      email_last_error: "E_RATE_LIMIT_EXCEEDED",
    });
    const token = delivered[0]?.inviteUrl.slice("/invite#".length) ?? "";
    expect(token).not.toBe("");
    expect(state.email_payload).not.toContain(token);
    expect(state.email_payload).not.toContain(RECIPIENT);

    failure = undefined;
    expect((await email.retryPendingEmail()).claimed).toBe(0);
    now += HOUR_MS;
    expect(await email.retryPendingEmail()).toEqual({ claimed: 1, sent: 1, failed: 0 });
    expect(delivered.map((delivery) => delivery.idempotencyKey)).toEqual([
      delivered[0]?.idempotencyKey,
      delivered[0]?.idempotencyKey,
    ]);
    expect(await emailState(id)).toEqual({
      email_status: "sent",
      email_attempts: 2,
      email_last_error: null,
      email_payload: null,
    });
  });

  it(`marks the email failed after ${MAX_EMAIL_ATTEMPTS} attempts and logs only the invitation id`, async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      failure = failWith("E_INTERNAL_SERVER_ERROR");
      const owner = await ownerWithTeam();
      const id = await invite(owner);
      for (let attempt = 2; attempt <= MAX_EMAIL_ATTEMPTS; attempt += 1) {
        now += 2 * HOUR_MS;
        expect((await email.retryPendingEmail()).claimed).toBe(1);
      }

      expect(await emailState(id)).toEqual({
        email_status: "failed",
        email_attempts: MAX_EMAIL_ATTEMPTS,
        email_last_error: "E_INTERNAL_SERVER_ERROR",
        email_payload: null,
      });
      now += 2 * HOUR_MS;
      expect((await email.retryPendingEmail()).claimed).toBe(0);
      expect(delivered).toHaveLength(MAX_EMAIL_ATTEMPTS);

      const logged = errors.mock.calls.map(([line]) => String(line));
      const failures = logged.filter((line) => line.includes("invitation.email_failed"));
      expect(failures.map((line) => JSON.parse(line) as unknown)).toEqual([
        { level: "error", event: "invitation.email_failed", invitation_id: id },
      ]);
      for (const line of logged) {
        expect(line).not.toContain(RECIPIENT);
        expect(line).not.toContain(LABEL);
        expect(line).not.toContain(TEAM_NAME);
        expect(line).not.toContain("Development Adult");
      }
    } finally {
      errors.mockRestore();
    }
  });

  it("sends once when two retry runs overlap", async () => {
    failure = failWith("E_RATE_LIMIT_EXCEEDED");
    const owner = await ownerWithTeam();
    const id = await invite(owner);
    failure = undefined;
    now += HOUR_MS;

    const reports = await Promise.all([email.retryPendingEmail(), email.retryPendingEmail()]);

    expect(reports.map((report) => report.claimed).toSorted()).toEqual([0, 1]);
    expect(delivered).toHaveLength(2);
    expect(await emailState(id)).toMatchObject({ email_status: "sent", email_attempts: 2 });
  });

  it("never sends a revoked invitation and clears its payload", async () => {
    failure = failWith("E_RATE_LIMIT_EXCEEDED");
    const owner = await ownerWithTeam();
    const id = await invite(owner);
    expect((await action(owner, id, "revoke")).status).toBe(200);
    failure = undefined;
    now += HOUR_MS;

    expect(await email.retryPendingEmail()).toEqual({ claimed: 1, sent: 0, failed: 0 });

    expect(delivered).toHaveLength(1);
    expect(await emailState(id)).toMatchObject({
      email_status: "cancelled",
      email_payload: null,
    });
  });

  it("does not mark a resent email sent when the older send finishes late", async () => {
    const owner = await ownerWithTeam();
    failure = failWith("E_RATE_LIMIT_EXCEEDED");
    const id = await invite(owner);
    failure = undefined;
    now += HOUR_MS;
    let resent = false;
    const resendDuringSend = async (delivery: InviteDelivery) => {
      delivered.push(delivery);
      if (resent) throw failWith("E_RATE_LIMIT_EXCEEDED");
      resent = true;
      expect((await action(owner, id, "resend")).status).toBe(200);
    };
    const swap = vi.spyOn(deliverer, "deliver").mockImplementation(resendDuringSend);
    try {
      expect(await email.retryPendingEmail()).toMatchObject({ claimed: 1, sent: 1 });
    } finally {
      swap.mockRestore();
    }

    expect(await emailState(id)).toMatchObject({
      email_status: "pending",
      email_attempts: 1,
      email_last_error: "E_RATE_LIMIT_EXCEEDED",
    });
    expect((await emailState(id)).email_payload).not.toBeNull();
  });
});
