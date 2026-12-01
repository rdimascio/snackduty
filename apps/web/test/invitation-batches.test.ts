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
  { DEV_PERSONAS, ensureDevelopmentPersona },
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
    "DELETE FROM lesto_jobs; DELETE FROM invitation_delivery_outbox; DELETE FROM adult_memberships; DELETE FROM invitations; DELETE FROM guardian_relationships; DELETE FROM memberships; DELETE FROM participants; DELETE FROM seasons; DELETE FROM teams; DELETE FROM lesto_sessions; DELETE FROM lesto_rate_limits; DELETE FROM accounts; DELETE FROM people;",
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
