import { createApp } from "@lesto/kernel";
import type { App } from "@lesto/kernel";
import { openSqlite } from "@lesto/runtime";
import type { AnyLestoResponse } from "@lesto/web";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { devSnackdaySignIn } from "../app/ballplayer/notice";
import { ballplayerNoticePage } from "../app/ballplayer/notice-page";
import { coachHome } from "../app/coach/home-page";
import { createApplication } from "../app/lib/server/composition";
import type { EmailMessage } from "../app/lib/server/email";
import {
  DEV_PERSONAS,
  ensureDevelopmentPersona,
  identityServices,
} from "../app/lib/server/identity";
import { aesGcmInvitationPayloadCipher } from "../app/lib/server/invitation-sends";
import { emailInviteDeliverer } from "../app/lib/server/invite-email";
import { COACH_ORGANIZATION_ID } from "../app/lib/server/organizations";
import { routeBrands, secureBrands } from "../app/server/brand-routing";
import { registerRuntimePages } from "../runtime/web-surface";

const SNACKDAY_HOST = "localhost:3000";
const COACH_HOST = "coach.localhost:3000";
const PUBLIC_BASE_URL = new URL("https://snackday.app");
const COACH_PRIMARY_HOST = "dimasciobaseball.com";
const SECOND_ADULT_EMAIL = "second-adult@snackday.test";
const sameOrigin = { "sec-fetch-site": "same-origin" };

const sent: EmailMessage[] = [];
const { db: sql } = await openSqlite(":memory:");
const services = await identityServices(sql, { mode: "development", clock: Date.now });
const application = createApplication({
  sql,
  db: services.db,
  sessions: services.sessions,
  mode: "development",
  clock: Date.now,
  developmentSignIn: true,
  inviteDelivery: emailInviteDeliverer({
    transport: {
      send: (message) => {
        sent.push(message);
        return Promise.resolve();
      },
    },
    publicBaseUrl: PUBLIC_BASE_URL,
    recipientEmails: () => Promise.resolve([SECOND_ADULT_EMAIL]),
  }),
  invitationCipher: aesGcmInvitationPayloadCipher(new Uint8Array(32).fill(5)),
});
const { config, invitationEmail } = application;
if (invitationEmail === undefined) throw new Error("Invitation email is not configured.");
const branded = routeBrands(config.app, {
  ballplayerNotice: ballplayerNoticePage(devSnackdaySignIn),
  coachHome,
});
await registerRuntimePages(branded);
const app: App = await createApp({ ...config, app: secureBrands(branded) });

async function clearState() {
  sent.length = 0;
  await sql.exec(
    "DELETE FROM invitation_sends; DELETE FROM adult_memberships; DELETE FROM invitations; DELETE FROM seasons; DELETE FROM teams; DELETE FROM lesto_sessions; DELETE FROM lesto_rate_limits; DELETE FROM accounts; DELETE FROM people;",
  );
}

beforeEach(clearState);
afterAll(clearState);

async function textOf(response: AnyLestoResponse): Promise<string> {
  const { body } = response;
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  return await new Response(body).text();
}

function header(response: AnyLestoResponse, name: string): string {
  const value = Object.entries(response.headers).find(([key]) => key.toLowerCase() === name)?.[1];
  return Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
}

async function signIn(persona?: "second-adult"): Promise<string> {
  const response = await app.handle("POST", "/api/dev/sign-in", {
    headers: { ...sameOrigin, host: SNACKDAY_HOST },
    ...(persona === undefined ? {} : { body: { persona } }),
  });
  expect(response.status).toBe(200);
  return header(response, "set-cookie").split(";", 1)[0] ?? "";
}

function post(cookie: string, host: string, path: string, body: unknown) {
  return app.handle("POST", path, { headers: { ...sameOrigin, cookie, host }, body });
}

async function invitedLink(host: string): Promise<URL> {
  const ownerCookie = await signIn();
  await ensureDevelopmentPersona(services.db, "second-adult");
  const team = await post(ownerCookie, host, "/api/teams", { name: "Linked Falcons" });
  expect(team.status).toBe(201);
  const teamId = (JSON.parse(await textOf(team)) as { team: { id: string } }).team.id;
  const invitation = await post(ownerCookie, host, `/api/teams/${teamId}/invitations`, {
    invitedRole: "adult",
    inviteeLabel: "Second adult",
    recipientBinding: {
      kind: "confirmed_person",
      personId: DEV_PERSONAS["second-adult"].personId,
    },
  });
  expect(invitation.status).toBe(201);
  expect(sent).toHaveLength(1);
  const line = (sent[0]?.text ?? "").split("\n").find((text) => text.startsWith("https://"));
  return new URL(line ?? "");
}

async function acceptThrough(link: URL) {
  const cookie = await signIn("second-adult");
  return post(cookie, link.host, "/api/invitations/accept", { token: link.hash.slice(1) });
}

describe("the invitation email link", () => {
  it("opens on the team organization's primary host and accepts there", async () => {
    const link = await invitedLink(COACH_HOST);

    expect(link.origin).toBe(`https://${COACH_PRIMARY_HOST}`);
    expect(link.pathname).toBe("/invite");
    const accepted = await acceptThrough(link);
    expect(accepted.status).toBe(200);
    expect(
      await sql
        .prepare(
          "SELECT teams.organization_id FROM adult_memberships JOIN teams ON teams.id = adult_memberships.team_id WHERE adult_memberships.person_id = ?",
        )
        .get([DEV_PERSONAS["second-adult"].personId]),
    ).toEqual({ organization_id: COACH_ORGANIZATION_ID });
  });

  it("keeps the configured public base URL for a Snackday team", async () => {
    const link = await invitedLink(SNACKDAY_HOST);

    expect(link.origin).toBe(PUBLIC_BASE_URL.origin);
    expect((await acceptThrough(link)).status).toBe(200);
  });
});
