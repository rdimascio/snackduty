import type { SqlDatabase } from "@lesto/db";
import { createApp } from "@lesto/kernel";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { hashBearerToken } from "../app/lib/server/bearer-tokens";
import { SNACKDAY_ORGANIZATION_ID } from "../app/lib/server/organizations";
import { batchInterference } from "./support/batch-interference";

process.env.LESTO_DB = ":memory:";
process.env.SNACKDAY_DEV_SIGN_IN = "true";

let interference: ReturnType<typeof batchInterference> | undefined;
const [
  { default: config, services, devInviteDelivery },
  { DEV_PERSONAS, DEV_SESSION_COOKIE, ensureDevelopmentPersona },
  { INVITATION_SENDS_PER_TEAM_PER_WINDOW },
] = await Promise.all([
  import("./support/application").then((module) =>
    module.testApplication(Date.now, {
      wrapSql: (sql) => {
        interference = batchInterference(sql);
        return interference.sql;
      },
    }),
  ),
  import("../app/lib/server/identity"),
  import("../app/lib/server/invitation-outbox"),
]);
if (interference === undefined) throw new Error("The batch interference wrapper is not installed.");
const between = interference;

const app = await createApp(config);

const ADULT_ID = DEV_PERSONAS["second-adult"].personId;
const DELIVERY_BATCH = "invitation_delivery_outbox";
const ACCEPT_BATCH = "accept_attempt_id";
const REVOKE_BATCH = 'UPDATE "invitations"';

async function clearState() {
  between.reset();
  await config.db.exec(
    "DELETE FROM verified_identity_emails; DELETE FROM provider_identity_links; DELETE FROM lesto_jobs; DELETE FROM invitation_delivery_outbox; DELETE FROM adult_memberships; DELETE FROM invitations; DELETE FROM guardian_relationships; DELETE FROM memberships; DELETE FROM participants; DELETE FROM seasons; DELETE FROM teams; DELETE FROM lesto_sessions; DELETE FROM lesto_rate_limits; DELETE FROM accounts; DELETE FROM people;",
  );
  devInviteDelivery.deliveries.splice(0);
}

beforeEach(clearState);
afterAll(clearState);

function json(response: { body: string }): unknown {
  return JSON.parse(response.body);
}

function header(response: { headers: Record<string, string | string[]> }, name: string): string {
  const value = Object.entries(response.headers).find(([key]) => key.toLowerCase() === name)?.[1];
  return Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
}

const sameOrigin = { "sec-fetch-site": "same-origin" };

async function signIn(persona?: "second-adult"): Promise<string> {
  const response = await app.handle("POST", "/api/dev/sign-in", {
    headers: sameOrigin,
    ...(persona === undefined ? {} : { body: { persona } }),
  });
  expect(response.status).toBe(200);
  return header(response, "set-cookie").split(";", 1)[0] ?? "";
}

interface Fixture {
  readonly ownerCookie: string;
  readonly adultCookie: string;
  readonly teamId: string;
}

async function buildFixture(): Promise<Fixture> {
  const ownerCookie = await signIn();
  const team = await app.handle("POST", "/api/teams", {
    headers: { ...sameOrigin, cookie: ownerCookie },
    body: { name: "Batch Falcons" },
  });
  expect(team.status).toBe(201);
  await ensureDevelopmentPersona(services.db, "second-adult");
  const adultCookie = await signIn("second-adult");
  return {
    ownerCookie,
    adultCookie,
    teamId: (json(team) as { team: { id: string } }).team.id,
  };
}

function invite(fixture: Fixture, cookie: string, body: Record<string, unknown>) {
  return app.handle("POST", `/api/teams/${fixture.teamId}/invitations`, {
    headers: { ...sameOrigin, cookie },
    body: {
      invitedRole: "adult",
      recipientBinding: { kind: "confirmed_person", personId: ADULT_ID },
      ...body,
    },
  });
}

async function invited(fixture: Fixture, body: Record<string, unknown>) {
  const response = await invite(fixture, fixture.ownerCookie, body);
  expect(response.status).toBe(201);
  const { invitation } = json(response) as { invitation: { id: string; inviteUrl: string } };
  return { id: invitation.id, token: invitation.inviteUrl.split("#")[1] ?? "" };
}

function accept(cookie: string, token: string) {
  return app.handle("POST", "/api/invitations/accept", {
    headers: { ...sameOrigin, cookie },
    body: { token },
  });
}

function invitationAction(
  fixture: Fixture,
  cookie: string,
  invitationId: string,
  action: "resend" | "revoke",
) {
  return app.handle("POST", `/api/teams/${fixture.teamId}/invitations/${invitationId}/${action}`, {
    headers: { ...sameOrigin, cookie },
  });
}

/** Make the second adult an owner-member of the team, so they may invite. */
async function ownerMember(fixture: Fixture): Promise<void> {
  const ownerInvitation = await invited(fixture, {
    invitedRole: "owner",
    inviteeLabel: "Co-owner",
  });
  expect((await accept(fixture.adultCookie, ownerInvitation.token)).status).toBe(200);
}

async function rows(sql: string, params: unknown[] = []): Promise<unknown[]> {
  return config.db.prepare(sql).all(params);
}

function invitationsLabelled(label: string) {
  return rows("SELECT id FROM invitations WHERE invitee_label = ?", [label]);
}

function outboxRowsFor(invitationId: string) {
  return rows("SELECT id FROM invitation_delivery_outbox WHERE invitation_id = ?", [invitationId]);
}

function invitationState(invitationId: string) {
  return config.db
    .prepare("SELECT status, token_hash, accepted_by_person_id FROM invitations WHERE id = ?")
    .get([invitationId]);
}

function activeMembershipsOf(fixture: Fixture, personId: string) {
  return rows(
    "SELECT role FROM adult_memberships WHERE team_id = ? AND person_id = ? AND status = 'active'",
    [fixture.teamId, personId],
  );
}

function downgradeAdultToReader() {
  return async (sql: SqlDatabase) => {
    await sql
      .prepare("UPDATE adult_memberships SET role = 'adult' WHERE person_id = ?")
      .run([ADULT_ID]);
  };
}

function setSnackdayStatus(status: string) {
  return async (sql: SqlDatabase) => {
    await sql
      .prepare("UPDATE organizations SET status = ? WHERE id = ?")
      .run([status, SNACKDAY_ORGANIZATION_ID]);
  };
}

const archiveSnackday = setSnackdayStatus("archived");
const restoreSnackday = setSnackdayStatus("active");

const TEAM_NOT_FOUND = { error: "team not found" };
const INVITATION_NOT_FOUND = { error: "invitation not found" };

describe("invitation create batch", () => {
  it("writes nothing and sends no email when the inviter is downgraded before the batch", async () => {
    const fixture = await buildFixture();
    await ownerMember(fixture);
    const sent = devInviteDelivery.deliveries.length;

    between.beforeNextBatch(DELIVERY_BATCH, downgradeAdultToReader());
    const response = await invite(fixture, fixture.adultCookie, { inviteeLabel: "Late helper" });

    expect(between.firedCount()).toBe(1);
    expect({ status: response.status, body: json(response) }).toEqual({
      status: 404,
      body: TEAM_NOT_FOUND,
    });
    expect(await invitationsLabelled("Late helper")).toEqual([]);
    expect(devInviteDelivery.deliveries).toHaveLength(sent);
  });

  it("writes nothing and sends no email when the organization is archived before the batch", async () => {
    const fixture = await buildFixture();
    const sent = devInviteDelivery.deliveries.length;

    try {
      between.beforeNextBatch(DELIVERY_BATCH, archiveSnackday);
      const response = await invite(fixture, fixture.ownerCookie, { inviteeLabel: "Archived" });

      expect(between.firedCount()).toBe(1);
      expect({ status: response.status, body: json(response) }).toEqual({
        status: 404,
        body: TEAM_NOT_FOUND,
      });
      expect(await invitationsLabelled("Archived")).toEqual([]);
      expect(await rows("SELECT id FROM invitation_delivery_outbox")).toEqual([]);
      expect(devInviteDelivery.deliveries).toHaveLength(sent);
    } finally {
      await restoreSnackday(config.db);
    }
  });

  it("stores one invitation and one email when another create of the same label lands first", async () => {
    const fixture = await buildFixture();
    let first: Awaited<ReturnType<typeof invite>> | undefined;

    between.beforeNextBatch(DELIVERY_BATCH, async () => {
      first = await invite(fixture, fixture.ownerCookie, { inviteeLabel: "Twice" });
    });
    const second = await invite(fixture, fixture.ownerCookie, { inviteeLabel: "Twice" });

    expect(between.firedCount()).toBe(1);
    expect(first?.status).toBe(201);
    expect({ status: second.status, body: json(second) }).toEqual({
      status: 409,
      body: { error: "invitation already pending" },
    });
    expect(await invitationsLabelled("Twice")).toHaveLength(1);
    expect(devInviteDelivery.deliveries).toHaveLength(1);
  });
});

describe("invitation resend batch", () => {
  it("keeps the old token and sends no email when the inviter is downgraded before the batch", async () => {
    const fixture = await buildFixture();
    await ownerMember(fixture);
    const created = await invite(fixture, fixture.adultCookie, { inviteeLabel: "Resend me" });
    expect(created.status).toBe(201);
    const invitationId = (json(created) as { invitation: { id: string } }).invitation.id;
    const before = await invitationState(invitationId);
    const sent = devInviteDelivery.deliveries.length;

    between.beforeNextBatch(DELIVERY_BATCH, downgradeAdultToReader());
    const response = await invitationAction(fixture, fixture.adultCookie, invitationId, "resend");

    expect(between.firedCount()).toBe(1);
    expect({ status: response.status, body: json(response) }).toEqual({
      status: 404,
      body: TEAM_NOT_FOUND,
    });
    expect(await invitationState(invitationId)).toEqual(before);
    expect(await outboxRowsFor(invitationId)).toHaveLength(1);
    expect(devInviteDelivery.deliveries).toHaveLength(sent);
  });

  it("keeps the old token and sends no email when the organization is archived before the batch", async () => {
    const fixture = await buildFixture();
    const invitation = await invited(fixture, { inviteeLabel: "Resend archived" });
    const before = await invitationState(invitation.id);
    const sent = devInviteDelivery.deliveries.length;

    try {
      between.beforeNextBatch(DELIVERY_BATCH, archiveSnackday);
      const response = await invitationAction(
        fixture,
        fixture.ownerCookie,
        invitation.id,
        "resend",
      );

      expect(between.firedCount()).toBe(1);
      expect({ status: response.status, body: json(response) }).toEqual({
        status: 404,
        body: TEAM_NOT_FOUND,
      });
      expect(await invitationState(invitation.id)).toEqual(before);
      expect(await outboxRowsFor(invitation.id)).toHaveLength(1);
      expect(devInviteDelivery.deliveries).toHaveLength(sent);
    } finally {
      await restoreSnackday(config.db);
    }
  });

  it("sends no email for an invitation revoked after the resend read", async () => {
    const fixture = await buildFixture();
    const invitation = await invited(fixture, { inviteeLabel: "Raced revoke" });
    const sent = devInviteDelivery.deliveries.length;
    let revoked: Awaited<ReturnType<typeof invitationAction>> | undefined;

    between.beforeNextBatch(DELIVERY_BATCH, async () => {
      revoked = await invitationAction(fixture, fixture.ownerCookie, invitation.id, "revoke");
    });
    const response = await invitationAction(fixture, fixture.ownerCookie, invitation.id, "resend");

    expect(between.firedCount()).toBe(1);
    expect(revoked?.status).toBe(200);
    expect({ status: response.status, body: json(response) }).toEqual({
      status: 409,
      body: { error: "invitation is not pending" },
    });
    expect(await invitationState(invitation.id)).toMatchObject({
      status: "revoked",
      token_hash: await hashBearerToken(invitation.token),
    });
    expect(await outboxRowsFor(invitation.id)).toHaveLength(1);
    expect(devInviteDelivery.deliveries).toHaveLength(sent);
  });
});

describe("invitation revoke batch", () => {
  it("answers 409 and leaves the grant when the invitation is accepted after the revoke read", async () => {
    const fixture = await buildFixture();
    const invitation = await invited(fixture, { inviteeLabel: "Accepted first" });

    between.beforeNextBatch(REVOKE_BATCH, async () => {
      expect((await accept(fixture.adultCookie, invitation.token)).status).toBe(200);
    });
    const response = await invitationAction(fixture, fixture.ownerCookie, invitation.id, "revoke");

    expect(between.firedCount()).toBe(1);
    expect({ status: response.status, body: json(response) }).toEqual({
      status: 409,
      body: { error: "invitation already accepted" },
    });
    expect(await invitationState(invitation.id)).toMatchObject({ status: "accepted" });
    expect(await activeMembershipsOf(fixture, ADULT_ID)).toEqual([{ role: "adult" }]);
  });
});

async function rosteredChild(fixture: Fixture): Promise<string> {
  const season = await app.handle("POST", `/api/teams/${fixture.teamId}/seasons`, {
    headers: { ...sameOrigin, cookie: fixture.ownerCookie },
    body: {
      label: "Spring 2026",
      startDate: "2026-03-01",
      endDate: "2026-06-01",
      timeZone: "UTC",
    },
  });
  expect(season.status).toBe(201);
  const seasonId = (json(season) as { season: { id: string } }).season.id;
  const added = await app.handle(
    "POST",
    `/api/teams/${fixture.teamId}/seasons/${seasonId}/participants`,
    {
      headers: { ...sameOrigin, cookie: fixture.ownerCookie },
      body: { displayName: "Casey Kid", birthDate: "2018-04-09" },
    },
  );
  expect(added.status).toBe(201);
  return (json(added) as { participant: { participantId: string } }).participant.participantId;
}

function guardianLinksOf(personId: string, participantId: string) {
  return rows(
    "SELECT relationship FROM guardian_relationships WHERE guardian_person_id = ? AND participant_id = ? AND status = 'active'",
    [personId, participantId],
  );
}

describe("invitation accept batch", () => {
  it("grants one membership and one guardian link to two concurrent accepts of one invitation", async () => {
    const fixture = await buildFixture();
    const participantId = await rosteredChild(fixture);
    const invitation = await invited(fixture, {
      inviteeLabel: "Casey's parent",
      participantId,
      relationship: "parent",
    });
    let first: Awaited<ReturnType<typeof accept>> | undefined;

    between.beforeNextBatch(ACCEPT_BATCH, async () => {
      first = await accept(fixture.adultCookie, invitation.token);
    });
    const second = await accept(fixture.adultCookie, invitation.token);

    expect(between.firedCount()).toBe(1);
    expect(first?.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body).toBe(first?.body);
    expect(await activeMembershipsOf(fixture, ADULT_ID)).toEqual([{ role: "adult" }]);
    expect(await guardianLinksOf(ADULT_ID, participantId)).toEqual([{ relationship: "parent" }]);
    expect(await invitationState(invitation.id)).toMatchObject({
      status: "accepted",
      accepted_by_person_id: ADULT_ID,
    });
  });

  it("keeps one active membership when two invitations for one adult are accepted at once", async () => {
    const fixture = await buildFixture();
    const adultInvitation = await invited(fixture, { inviteeLabel: "As adult" });
    const ownerInvitation = await invited(fixture, {
      invitedRole: "owner",
      inviteeLabel: "As owner",
    });
    let first: Awaited<ReturnType<typeof accept>> | undefined;

    between.beforeNextBatch(ACCEPT_BATCH, async () => {
      first = await accept(fixture.adultCookie, adultInvitation.token);
    });
    const second = await accept(fixture.adultCookie, ownerInvitation.token);

    expect(between.firedCount()).toBe(1);
    expect(first?.status).toBe(200);
    expect(second.status).toBe(200);
    expect(json(second)).toMatchObject({ membership: { role: "owner" } });
    expect(await activeMembershipsOf(fixture, ADULT_ID)).toEqual([{ role: "owner" }]);
  });

  it("writes nothing when the invitation is revoked after the accept read", async () => {
    const fixture = await buildFixture();
    const invitation = await invited(fixture, { inviteeLabel: "Revoked meanwhile" });

    between.beforeNextBatch(ACCEPT_BATCH, async (sql) => {
      await sql
        .prepare("UPDATE invitations SET status = 'revoked' WHERE id = ?")
        .run([invitation.id]);
    });
    const response = await accept(fixture.adultCookie, invitation.token);

    expect(between.firedCount()).toBe(1);
    expect({ status: response.status, body: json(response) }).toEqual({
      status: 404,
      body: INVITATION_NOT_FOUND,
    });
    expect(await invitationState(invitation.id)).toMatchObject({
      status: "revoked",
      accepted_by_person_id: null,
    });
    expect(await activeMembershipsOf(fixture, ADULT_ID)).toEqual([]);
  });

  it("writes nothing when the invitation expires after the accept read", async () => {
    const fixture = await buildFixture();
    const invitation = await invited(fixture, { inviteeLabel: "Expired meanwhile" });

    between.beforeNextBatch(ACCEPT_BATCH, async (sql) => {
      await sql
        .prepare("UPDATE invitations SET expires_at = ? WHERE id = ?")
        .run([new Date(Date.now() - 1_000).toISOString(), invitation.id]);
    });
    const response = await accept(fixture.adultCookie, invitation.token);

    expect(between.firedCount()).toBe(1);
    expect({ status: response.status, body: json(response) }).toEqual({
      status: 404,
      body: INVITATION_NOT_FOUND,
    });
    expect(await invitationState(invitation.id)).toMatchObject({
      status: "pending",
      accepted_by_person_id: null,
    });
    expect(await activeMembershipsOf(fixture, ADULT_ID)).toEqual([]);
  });
});

const THIRD_PERSON_ID = "person_batch_third_adult";
const THIRD_ACCOUNT_ID = "account_batch_third_adult";
const SHARED_EMAIL = "shared-parent@example.test";

/** A third signed-in adult with an active account, for races between two eligible adults. */
async function thirdAdult(): Promise<string> {
  const nowIso = new Date().toISOString();
  await config.db
    .prepare(
      "INSERT INTO people (id, display_name, status, created_at, updated_at) VALUES (?, 'Third Adult', 'active', ?, ?)",
    )
    .run([THIRD_PERSON_ID, nowIso, nowIso]);
  await config.db
    .prepare(
      "INSERT INTO accounts (id, person_id, status, created_at, updated_at) VALUES (?, ?, 'active', ?, ?)",
    )
    .run([THIRD_ACCOUNT_ID, THIRD_PERSON_ID, nowIso, nowIso]);
  const session = await services.sessions.create(THIRD_ACCOUNT_ID, 600_000);
  return `${DEV_SESSION_COOKIE}=${session.token}`;
}

async function verifyEmail(accountId: string, email: string): Promise<string> {
  const nowIso = new Date().toISOString();
  const linkId = `provider_identity_link_${accountId}`;
  const emailId = `verified_identity_email_${accountId}`;
  await config.db
    .prepare(
      "INSERT INTO provider_identity_links (id, provider, issuer, subject, account_id, created_at, updated_at) VALUES (?, 'apple', 'https://appleid.apple.com', ?, ?, ?, ?)",
    )
    .run([linkId, accountId, accountId, nowIso, nowIso]);
  await config.db
    .prepare(
      "INSERT INTO verified_identity_emails (id, link_id, account_id, normalized_email, status, verified_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?)",
    )
    .run([emailId, linkId, accountId, email, nowIso, nowIso]);
  return emailId;
}

function emailBound(email: string) {
  return { recipientBinding: { kind: "verified_email", email } };
}

/** A placeholder guardian on the child: a person with no account. */
async function placeholderGuardian(fixture: Fixture, participantId: string): Promise<string> {
  const attached = await app.handle("POST", `/api/participants/${participantId}/guardians`, {
    headers: { ...sameOrigin, cookie: fixture.ownerCookie },
    body: { displayName: "Placeholder Parent", relationship: "guardian" },
  });
  expect(attached.status).toBe(201);
  return (json(attached) as { guardian: { guardianId: string } }).guardian.guardianId;
}

function claimPlaceholder(relationshipId: string) {
  return async (sql: SqlDatabase) => {
    const nowIso = new Date().toISOString();
    await sql
      .prepare(
        "INSERT INTO accounts (id, person_id, status, created_at, updated_at) SELECT 'account_placeholder_claimed', guardian_person_id, 'active', ?, ? FROM guardian_relationships WHERE id = ?",
      )
      .run([nowIso, nowIso, relationshipId]);
  };
}

describe("invitation accept batch, review cases", () => {
  it("keeps one guardian link when a plain and a replacing invitation for one child are accepted at once", async () => {
    const fixture = await buildFixture();
    const participantId = await rosteredChild(fixture);
    const team = await invited(fixture, { inviteeLabel: "Team first" });
    expect((await accept(fixture.adultCookie, team.token)).status).toBe(200);
    const placeholderId = await placeholderGuardian(fixture, participantId);
    const plain = await invited(fixture, {
      inviteeLabel: "Plain link",
      participantId,
      relationship: "parent",
    });
    const replacing = await invited(fixture, {
      inviteeLabel: "Replacing link",
      participantId,
      relationship: "guardian",
      replacesGuardianRelationshipId: placeholderId,
    });

    between.beforeNextBatch(ACCEPT_BATCH, async () => {
      expect((await accept(fixture.adultCookie, plain.token)).status).toBe(200);
    });
    const response = await accept(fixture.adultCookie, replacing.token);

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(200);
    expect(await guardianLinksOf(ADULT_ID, participantId)).toHaveLength(1);
    expect(
      await rows("SELECT status FROM guardian_relationships WHERE id = ?", [placeholderId]),
    ).toEqual([{ status: "revoked" }]);
  });

  it("grants nothing when the matching verified email is deactivated after the accept read", async () => {
    const fixture = await buildFixture();
    const emailId = await verifyEmail(DEV_PERSONAS["second-adult"].accountId, SHARED_EMAIL);
    const invitation = await invited(fixture, {
      inviteeLabel: "Email bound",
      ...emailBound(SHARED_EMAIL),
    });

    between.beforeNextBatch(ACCEPT_BATCH, async (sql) => {
      await sql
        .prepare("UPDATE verified_identity_emails SET status = 'retired' WHERE id = ?")
        .run([emailId]);
    });
    const response = await accept(fixture.adultCookie, invitation.token);

    expect(between.firedCount()).toBe(1);
    expect({ status: response.status, body: json(response) }).toEqual({
      status: 404,
      body: INVITATION_NOT_FOUND,
    });
    expect(await invitationState(invitation.id)).toMatchObject({ status: "pending" });
    expect(await activeMembershipsOf(fixture, ADULT_ID)).toEqual([]);
  });

  it("grants only the adult whose accept claimed an email invitation two eligible adults race for", async () => {
    const fixture = await buildFixture();
    const thirdCookie = await thirdAdult();
    await verifyEmail(DEV_PERSONAS["second-adult"].accountId, SHARED_EMAIL);
    await verifyEmail(THIRD_ACCOUNT_ID, SHARED_EMAIL);
    const invitation = await invited(fixture, {
      inviteeLabel: "Shared address",
      ...emailBound(SHARED_EMAIL),
    });
    let winner: Awaited<ReturnType<typeof accept>> | undefined;

    between.beforeNextBatch(ACCEPT_BATCH, async () => {
      winner = await accept(thirdCookie, invitation.token);
    });
    const loser = await accept(fixture.adultCookie, invitation.token);

    expect(between.firedCount()).toBe(1);
    expect(winner?.status).toBe(200);
    expect({ status: loser.status, body: json(loser) }).toEqual({
      status: 404,
      body: INVITATION_NOT_FOUND,
    });
    expect(await invitationState(invitation.id)).toMatchObject({
      status: "accepted",
      accepted_by_person_id: THIRD_PERSON_ID,
    });
    expect(await activeMembershipsOf(fixture, THIRD_PERSON_ID)).toEqual([{ role: "adult" }]);
    expect(await activeMembershipsOf(fixture, ADULT_ID)).toEqual([]);
  });

  it("grants nothing when the team is archived after the accept read", async () => {
    const fixture = await buildFixture();
    const invitation = await invited(fixture, { inviteeLabel: "Archived team" });

    between.beforeNextBatch(ACCEPT_BATCH, async (sql) => {
      await sql.prepare("UPDATE teams SET status = 'archived' WHERE id = ?").run([fixture.teamId]);
    });
    const response = await accept(fixture.adultCookie, invitation.token);

    expect(between.firedCount()).toBe(1);
    expect({ status: response.status, body: json(response) }).toEqual({
      status: 404,
      body: INVITATION_NOT_FOUND,
    });
    expect(await invitationState(invitation.id)).toMatchObject({ status: "pending" });
    expect(await activeMembershipsOf(fixture, ADULT_ID)).toEqual([]);
  });

  it("grants nothing when the placeholder gets an account after the accept read", async () => {
    const fixture = await buildFixture();
    const participantId = await rosteredChild(fixture);
    const placeholderId = await placeholderGuardian(fixture, participantId);
    const invitation = await invited(fixture, {
      inviteeLabel: "Replace on accept",
      participantId,
      relationship: "guardian",
      replacesGuardianRelationshipId: placeholderId,
    });

    between.beforeNextBatch(ACCEPT_BATCH, claimPlaceholder(placeholderId));
    const response = await accept(fixture.adultCookie, invitation.token);

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(404);
    expect(await guardianLinksOf(ADULT_ID, participantId)).toEqual([]);
    expect(await activeMembershipsOf(fixture, ADULT_ID)).toEqual([]);
  });
});

describe("invitation create batch, review cases", () => {
  it("writes nothing when the child leaves the roster before the batch", async () => {
    const fixture = await buildFixture();
    const participantId = await rosteredChild(fixture);

    between.beforeNextBatch(DELIVERY_BATCH, async (sql) => {
      await sql
        .prepare("UPDATE memberships SET status = 'inactive' WHERE member_participant_id = ?")
        .run([participantId]);
    });
    const response = await invite(fixture, fixture.ownerCookie, {
      inviteeLabel: "Unrostered",
      participantId,
      relationship: "parent",
    });

    expect(between.firedCount()).toBe(1);
    expect({ status: response.status, body: json(response) }).toEqual({
      status: 404,
      body: { error: "participant not found" },
    });
    expect(await invitationsLabelled("Unrostered")).toEqual([]);
    expect(devInviteDelivery.deliveries).toHaveLength(0);
  });

  it("writes nothing when the recipient is deactivated before the batch", async () => {
    const fixture = await buildFixture();

    between.beforeNextBatch(DELIVERY_BATCH, async (sql) => {
      await sql.prepare("UPDATE people SET status = 'inactive' WHERE id = ?").run([ADULT_ID]);
    });
    const response = await invite(fixture, fixture.ownerCookie, { inviteeLabel: "Gone" });

    expect(between.firedCount()).toBe(1);
    expect({ status: response.status, body: json(response) }).toEqual({
      status: 422,
      body: { error: "invitation recipient is not eligible" },
    });
    expect(await invitationsLabelled("Gone")).toEqual([]);
    expect(devInviteDelivery.deliveries).toHaveLength(0);
  });

  it("writes nothing when the placeholder gets an account before the batch", async () => {
    const fixture = await buildFixture();
    const participantId = await rosteredChild(fixture);
    const placeholderId = await placeholderGuardian(fixture, participantId);

    between.beforeNextBatch(DELIVERY_BATCH, claimPlaceholder(placeholderId));
    const response = await invite(fixture, fixture.ownerCookie, {
      inviteeLabel: "Claimed placeholder",
      participantId,
      relationship: "guardian",
      replacesGuardianRelationshipId: placeholderId,
    });

    expect(between.firedCount()).toBe(1);
    expect({ status: response.status, body: json(response) }).toEqual({
      status: 422,
      body: { error: "invitation recipient is not eligible" },
    });
    expect(await invitationsLabelled("Claimed placeholder")).toEqual([]);
    expect(devInviteDelivery.deliveries).toHaveLength(0);
  });

  it("writes nothing when another send fills the team budget before the batch", async () => {
    const fixture = await buildFixture();
    const first = await invited(fixture, { inviteeLabel: "Budget seed" });
    const sent = devInviteDelivery.deliveries.length;

    between.beforeNextBatch(DELIVERY_BATCH, async (sql) => {
      const nowIso = new Date().toISOString();
      for (let send = 1; send < INVITATION_SENDS_PER_TEAM_PER_WINDOW; send += 1) {
        await sql
          .prepare(
            "INSERT INTO invitation_delivery_outbox (id, invitation_id, delivery_key, token_hash, encrypted_payload, status, created_at, updated_at, queued_by_person_id) VALUES (?, ?, ?, 'filler', 'filler', 'cancelled', ?, ?, ?)",
          )
          .run([
            `invitation_delivery_filler_${send}`,
            first.id,
            `filler:${send}`,
            nowIso,
            nowIso,
            DEV_PERSONAS.default.personId,
          ]);
      }
    });
    const response = await invite(fixture, fixture.ownerCookie, { inviteeLabel: "Over budget" });

    expect(between.firedCount()).toBe(1);
    expect({ status: response.status, body: json(response) }).toEqual({
      status: 429,
      body: { error: "invitation limit reached" },
    });
    expect(await invitationsLabelled("Over budget")).toEqual([]);
    expect(devInviteDelivery.deliveries).toHaveLength(sent);
  });
});
