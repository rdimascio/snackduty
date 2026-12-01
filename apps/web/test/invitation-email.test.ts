import type { SqlDatabase } from "@lesto/db";
import { createApp } from "@lesto/kernel";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_EMAIL_ATTEMPTS } from "../app/lib/server/email-status";
import { eraseAccount } from "../app/lib/server/erasure";
import { DEV_PERSONAS, ensureDevelopmentPersona } from "../app/lib/server/identity";
import type { InviteDeliverer, InviteDelivery } from "../app/lib/server/invite-delivery";

process.env.LESTO_DB = ":memory:";
process.env.SNACKDAY_DEV_SIGN_IN = "true";

const START = Date.parse("2026-11-30T12:00:00.000Z");
const HOUR_MS = 60 * 60_000;
const RECIPIENT = "recipient@example.test";
const LABEL = "Maya's dad";
const TEAM_NAME = "Email Falcons";
const OWNER_NAME = DEV_PERSONAS.default.displayName;
const OTHER_ADULT = DEV_PERSONAS["second-adult"];
const PROTECTED_VALUES = [RECIPIENT, LABEL, TEAM_NAME, OWNER_NAME, OTHER_ADULT.displayName];
const CLAIM_STATEMENT = 'SET "email_attempts"';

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

let beforeNextClaim: ((sql: SqlDatabase) => Promise<void>) | undefined;

/** Runs `beforeNextClaim` on the raw handle just before the next email claim UPDATE. */
function interferingBeforeClaim(sql: SqlDatabase): SqlDatabase {
  return {
    ...(sql.dialect === undefined ? {} : { dialect: sql.dialect }),
    exec: (text) => sql.exec(text),
    transaction: (fn) => sql.transaction(fn),
    batch: (statements) => sql.batch(statements),
    prepare(text) {
      const statement = sql.prepare(text);
      if (!text.includes(CLAIM_STATEMENT)) return statement;
      return {
        async run(params) {
          const interference = beforeNextClaim;
          beforeNextClaim = undefined;
          if (interference !== undefined) await interference(sql);
          return statement.run(params);
        },
        get: (params) => statement.get(params),
        all: (params) => statement.all(params),
      };
    },
  };
}

const application = await import("./support/application").then((module) =>
  module.testApplication(() => now, {
    inviteDelivery: deliverer,
    wrapSql: interferingBeforeClaim,
  }),
);
const { default: config, invitationEmail, services } = application;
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
  beforeNextClaim = undefined;
  delivered.length = 0;
  await config.db.exec(
    "DELETE FROM invitation_sends; DELETE FROM adult_memberships; DELETE FROM invitations; DELETE FROM seasons; DELETE FROM teams; DELETE FROM lesto_sessions; DELETE FROM lesto_rate_limits; DELETE FROM verified_identity_emails; DELETE FROM provider_identity_links; DELETE FROM accounts; DELETE FROM people;",
  );
}

beforeEach(clearState);
afterAll(clearState);

function header(response: { headers: Record<string, string | string[]> }, name: string): string {
  const value = Object.entries(response.headers).find(([key]) => key.toLowerCase() === name)?.[1];
  return Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
}

async function signIn(persona?: "second-adult"): Promise<string> {
  const signedIn = await app.handle("POST", "/api/dev/sign-in", {
    headers: sameOrigin,
    ...(persona === undefined ? {} : { body: { persona } }),
  });
  expect(signedIn.status).toBe(200);
  return header(signedIn, "set-cookie").split(";", 1)[0] ?? "";
}

async function ownerWithTeam(): Promise<{ cookie: string; teamId: string }> {
  const cookie = await signIn();
  const team = await app.handle("POST", "/api/teams", {
    headers: { ...sameOrigin, cookie },
    body: { name: TEAM_NAME },
  });
  expect(team.status).toBe(201);
  return { cookie, teamId: (JSON.parse(team.body) as { team: { id: string } }).team.id };
}

async function invite(
  owner: { cookie: string; teamId: string },
  recipientBinding: unknown = { kind: "verified_email", email: RECIPIENT },
): Promise<string> {
  const response = await app.handle("POST", `/api/teams/${owner.teamId}/invitations`, {
    headers: { ...sameOrigin, cookie: owner.cookie },
    body: { invitedRole: "adult", inviteeLabel: LABEL, recipientBinding },
  });
  expect(response.status).toBe(201);
  return (JSON.parse(response.body) as { invitation: { id: string } }).invitation.id;
}

/** An invitation whose first send failed: `pending`, one attempt, a sealed payload. */
async function pendingInvitation(owner: { cookie: string; teamId: string }): Promise<string> {
  failure = failWith("E_RATE_LIMIT_EXCEEDED");
  const id = await invite(owner);
  failure = undefined;
  expect(await emailState(id)).toMatchObject({ email_status: "pending", email_attempts: 1 });
  return id;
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
  email_next_attempt_at: string | null;
}

async function emailState(id: string): Promise<EmailState> {
  return (await config.db
    .prepare(
      "SELECT email_status, email_attempts, email_last_error, email_payload, email_next_attempt_at FROM invitations WHERE id = ?",
    )
    .get([id])) as EmailState;
}

const SETTLED_WITHOUT_SEND = {
  email_status: "cancelled",
  email_payload: null,
  email_next_attempt_at: null,
};

async function sendCount(id: string): Promise<number> {
  return (
    await config.db.prepare("SELECT id FROM invitation_sends WHERE invitation_id = ?").all([id])
  ).length;
}

/** Every log call holds exactly one argument, and no argument holds a protected value. */
function loggedLines(calls: readonly (readonly unknown[])[]): string[] {
  for (const call of calls) {
    expect(call).toHaveLength(1);
    for (const argument of call) {
      const text = typeof argument === "string" ? argument : JSON.stringify(argument);
      for (const value of PROTECTED_VALUES) {
        expect({ text, leaked: text.includes(value) }).toEqual({ text, leaked: false });
      }
    }
  }
  return calls.map(([line]) => String(line));
}

describe("invitation email on the invitation row", () => {
  it("sends once per create and once per resend, then clears the sealed payload", async () => {
    const owner = await ownerWithTeam();
    const id = await invite(owner);

    expect(delivered).toHaveLength(1);
    expect(await emailState(id)).toMatchObject({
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
    const owner = await ownerWithTeam();
    const id = await pendingInvitation(owner);

    const state = await emailState(id);
    expect(state.email_last_error).toBe("E_RATE_LIMIT_EXCEEDED");
    const token = delivered[0]?.inviteUrl.slice("/invite#".length) ?? "";
    expect(token).not.toBe("");
    expect(state.email_payload).not.toContain(token);
    expect(state.email_payload).not.toContain(RECIPIENT);

    expect((await email.retryPendingEmail()).claimed).toBe(0);
    now += HOUR_MS;
    expect(await email.retryPendingEmail()).toEqual({ claimed: 1, sent: 1, failed: 0 });
    expect(delivered.map((delivery) => delivery.idempotencyKey)).toEqual([
      delivered[0]?.idempotencyKey,
      delivered[0]?.idempotencyKey,
    ]);
    expect(await emailState(id)).toMatchObject({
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

      expect(await emailState(id)).toMatchObject({
        email_status: "failed",
        email_attempts: MAX_EMAIL_ATTEMPTS,
        email_last_error: "E_INTERNAL_SERVER_ERROR",
        email_payload: null,
      });
      now += 2 * HOUR_MS;
      expect((await email.retryPendingEmail()).claimed).toBe(0);
      expect(delivered).toHaveLength(MAX_EMAIL_ATTEMPTS);

      const failures = loggedLines(errors.mock.calls).filter((line) =>
        line.includes("invitation.email_failed"),
      );
      expect(failures.map((line) => JSON.parse(line) as unknown)).toEqual([
        { level: "error", event: "invitation.email_failed", invitation_id: id },
      ]);
    } finally {
      errors.mockRestore();
    }
  });

  it("fails a row left pending at the attempt cap without calling the deliverer", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const owner = await ownerWithTeam();
      const id = await pendingInvitation(owner);
      await config.db
        .prepare("UPDATE invitations SET email_attempts = ? WHERE id = ?")
        .run([MAX_EMAIL_ATTEMPTS, id]);
      now += 2 * HOUR_MS;

      expect(await email.retryPendingEmail()).toEqual({ claimed: 1, sent: 0, failed: 1 });

      expect(delivered).toHaveLength(1);
      expect(await emailState(id)).toMatchObject({
        email_status: "failed",
        email_attempts: MAX_EMAIL_ATTEMPTS,
        email_payload: null,
      });
      expect(loggedLines(errors.mock.calls)).toEqual([
        JSON.stringify({ level: "error", event: "invitation.email_failed", invitation_id: id }),
      ]);
    } finally {
      errors.mockRestore();
    }
  });

  it("sends once when two retry runs overlap", async () => {
    const owner = await ownerWithTeam();
    const id = await pendingInvitation(owner);
    now += HOUR_MS;

    const reports = await Promise.all([email.retryPendingEmail(), email.retryPendingEmail()]);

    expect(reports.map((report) => report.claimed).toSorted()).toEqual([0, 1]);
    expect(delivered).toHaveLength(2);
    expect(await emailState(id)).toMatchObject({ email_status: "sent", email_attempts: 2 });
  });

  it("skips a row another worker claimed after this run read it", async () => {
    const owner = await ownerWithTeam();
    const id = await pendingInvitation(owner);
    now += 2 * HOUR_MS;
    beforeNextClaim = async (sql) => {
      await sql
        .prepare(
          "UPDATE invitations SET email_attempts = email_attempts + 1, email_next_attempt_at = ? WHERE id = ?",
        )
        .run([new Date(START + HOUR_MS).toISOString(), id]);
    };

    expect((await email.retryPendingEmail()).claimed).toBe(0);
    expect(delivered).toHaveLength(1);
  });

  it("does not send a row whose next attempt is not due yet", async () => {
    const owner = await ownerWithTeam();
    const id = await pendingInvitation(owner);

    expect(await email.deliver(id)).toBe("skipped");
    expect(delivered).toHaveLength(1);
    expect(await emailState(id)).toMatchObject({ email_status: "pending", email_attempts: 1 });
  });

  it("does not send when a revoke lands after the retry read the row", async () => {
    const owner = await ownerWithTeam();
    const id = await pendingInvitation(owner);
    now += HOUR_MS;
    beforeNextClaim = async (sql) => {
      await sql.prepare("UPDATE invitations SET status = 'revoked' WHERE id = ?").run([id]);
    };

    await email.retryPendingEmail();

    expect(delivered).toHaveLength(1);
  });

  it("does not send when the invitation expires after the retry read the row", async () => {
    const owner = await ownerWithTeam();
    const id = await pendingInvitation(owner);
    now += HOUR_MS;
    beforeNextClaim = async (sql) => {
      await sql
        .prepare("UPDATE invitations SET expires_at = ? WHERE id = ?")
        .run([new Date(START).toISOString(), id]);
    };

    await email.retryPendingEmail();

    expect(delivered).toHaveLength(1);
  });

  it("cancels the pending email and clears its payload in the revoke batch", async () => {
    const owner = await ownerWithTeam();
    const id = await pendingInvitation(owner);

    expect((await action(owner, id, "revoke")).status).toBe(200);

    expect(await emailState(id)).toMatchObject(SETTLED_WITHOUT_SEND);
    now += HOUR_MS;
    expect((await email.retryPendingEmail()).claimed).toBe(0);
    expect(delivered).toHaveLength(1);
  });

  it("cancels the pending email and clears its payload in the accept batch", async () => {
    const owner = await ownerWithTeam();
    await ensureDevelopmentPersona(services.db, "second-adult");
    failure = failWith("E_RATE_LIMIT_EXCEEDED");
    const id = await invite(owner, { kind: "confirmed_person", personId: OTHER_ADULT.personId });
    failure = undefined;
    const token = delivered[0]?.inviteUrl.slice("/invite#".length) ?? "";

    const accepted = await app.handle("POST", "/api/invitations/accept", {
      headers: { ...sameOrigin, cookie: await signIn("second-adult") },
      body: { token },
    });

    expect(accepted.status).toBe(200);
    expect(await emailState(id)).toMatchObject(SETTLED_WITHOUT_SEND);
  });

  it("cancels pending email on invitations an erased adult created", async () => {
    const owner = await ownerWithTeam();
    await ensureDevelopmentPersona(services.db, "second-adult");
    const id = await pendingInvitation(owner);
    await config.db
      .prepare("UPDATE invitations SET created_by_person_id = ? WHERE id = ?")
      .run([OTHER_ADULT.personId, id]);

    const outcome = await eraseAccount(
      services.db,
      { accountId: OTHER_ADULT.accountId, personId: OTHER_ADULT.personId },
      new Date(now).toISOString(),
    );

    expect(outcome).toEqual({ status: "erased" });
    expect(await emailState(id)).toMatchObject(SETTLED_WITHOUT_SEND);
  });

  it("cancels pending email on invitations addressed to an erased adult", async () => {
    const owner = await ownerWithTeam();
    await ensureDevelopmentPersona(services.db, "second-adult");
    const id = await pendingInvitation(owner);
    await config.db
      .prepare(
        "UPDATE invitations SET recipient_kind = 'confirmed_person', recipient_email = NULL, recipient_person_id = ? WHERE id = ?",
      )
      .run([OTHER_ADULT.personId, id]);

    await eraseAccount(
      services.db,
      { accountId: OTHER_ADULT.accountId, personId: OTHER_ADULT.personId },
      new Date(now).toISOString(),
    );

    expect(await emailState(id)).toMatchObject(SETTLED_WITHOUT_SEND);
  });

  it("does not mark a resent email sent when the first send finishes after the resend", async () => {
    const owner = await ownerWithTeam();
    let id = "";
    let resent = false;
    const resendDuringFirstSend = async (delivery: InviteDelivery) => {
      delivered.push(delivery);
      if (resent) throw failWith("E_RATE_LIMIT_EXCEEDED");
      resent = true;
      id = delivery.invitationId;
      expect((await action(owner, id, "resend")).status).toBe(200);
    };
    const swap = vi.spyOn(deliverer, "deliver").mockImplementation(resendDuringFirstSend);
    try {
      await invite(owner);
    } finally {
      swap.mockRestore();
    }

    expect(delivered).toHaveLength(2);
    expect(await emailState(id)).toMatchObject({
      email_status: "pending",
      email_attempts: 1,
      email_last_error: "E_RATE_LIMIT_EXCEEDED",
    });
    expect((await emailState(id)).email_payload).not.toBeNull();
  });
});
