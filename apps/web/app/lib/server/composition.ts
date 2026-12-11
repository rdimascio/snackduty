import type { SessionService as Sessions } from "./application-contracts";
import type { Db, Dialect } from "@lesto/db";

import { lesto } from "@lesto/web";
import type { Handler, Lesto } from "@lesto/web";
import type { Clock } from "./application-contracts";
import type { LestoAppConfig } from "@lesto/kernel";

import { bindAppServices } from "./app-services";
import {
  createAuthentication,
  createAuthenticationSchema,
  verifiedRecipientEmails,
} from "./authentication";
import { registerSessionRoutes } from "./session-routes";
import { registerErasureRoutes } from "./erasure";
import {
  addSignInClaimMarkers,
  createEmailSignIn,
  createEmailSignInSchema,
  registerEmailSignInRoutes,
} from "./email-sign-in";
import type { EmailSignInDelivery } from "./email-sign-in";
import {
  authenticatedAdult,
  createIdentity,
  devPersonaFromBody,
  DEV_SESSION_TTL_MS,
  developmentSessionCookie,
} from "./identity";
import { devPersonaProvider } from "./identity-providers";
import { registerAttendanceRoutes } from "./attendance";
import {
  addCalendarFeedOneActiveIndex,
  createCalendarFeeds,
  registerCalendarFeedRoutes,
} from "./calendar-feeds";
import { createDuties, registerDutyRoutes } from "./duties";
import { createEvents, registerEventRoutes } from "./events";
import { createEventCreationReceipts } from "./event-creation-receipts";
import { devInviteDeliverer } from "./invite-delivery";
import type { InviteDeliverer } from "./invite-delivery";
import {
  addInvitationAcceptMarkers,
  createInvitations,
  createInvitationRecipientBinding,
  registerInvitationRoutes,
} from "./invitations";
import type { InvitationRouteOptions } from "./invitations";
import {
  addOutboxQueuedBy,
  createInvitationEmail,
  createInvitationOutbox,
  moveInvitationEmailToRows,
} from "./invitation-sends";
import type { InvitationPayloadCipher } from "./invitation-sends";
import type { CurrentAfterResponse } from "./email-status";
import { registerRosterImportRoutes } from "./roster-import";
import { createRoster, registerRosterRoutes } from "./roster";
import { addRosterNameKeys } from "./roster-name-keys";
import { createBatchGuard } from "./authorization";
import { createOrganizations } from "./organizations";
import { registerTeamReadRoutes } from "./team-reads";
import { addSeasonLessonAgeBand, createTeamsAndSeasons, registerTeamRoutes } from "./teams";
import { createLessonAnswers, lessonServices, registerLessonRoutes } from "../../lessons/lessons";
import type { LessonOptions } from "../../lessons/lessons";
import { registerLessonMediaRoutes } from "../../lessons/lesson-media";
import { registerSkillCardRoutes } from "../../skills/skill-card";
import { createSkillEvents } from "../../skills/skill-events";
import {
  createLessonRequestOperations,
  createLessonRequests,
  moveLessonRequestEmailToRows,
} from "../../coach/lesson-requests";
import type { LessonRequestDelivery } from "../../coach/lesson-requests";
import { bookingPostRateLimit } from "../../coach/booking-rate-limit";
import type { CoachBookingServices } from "../../coach/booking-pages";

// The client/styles surface every route composes onto. Domain routes are
// registered by their own modules below — each owns its schema, migration, and
// authorization, so nothing unauthenticated is reachable from here.
//
// Migration versions start at 003: 001/002 were the create-lesto starter's
// `posts` table and its seed rows, deleted before first deploy. The migrator
// keys off a `schema_migrations` version LEDGER, not array position, so the gap
// is inert — a database that already applied them keeps a harmless orphan row.
function buildBaseApp(db: Db, sessions: Sessions, clock: Clock) {
  return lesto()
    .client("/client.js")
    .styles("/styles.css")
    .use((c, next) => {
      bindAppServices(c, { db, sessions, clock });
      return next();
    });
}

export function buildApp(
  db: Db,
  sessions: Sessions,
  developmentSignIn: boolean,
  inviteDelivery: InviteDeliverer = devInviteDeliverer(),
  clock: Clock = Date.now,
  exposeCalendarFeeds = true,
  invitationOptions: InvitationRouteOptions = {},
) {
  if (developmentSignIn && sessions.mode !== "development") {
    throw new Error("Development sign-in requires development session services.");
  }
  let app: Lesto = buildBaseApp(db, sessions, clock);
  app = registerTeamRoutes(app, db, sessions, clock);
  app = registerRosterRoutes(app, db, sessions, clock);
  app = registerRosterImportRoutes(app, db, sessions, clock);
  app = registerTeamReadRoutes(app, db, sessions, clock);
  app = registerInvitationRoutes(app, db, sessions, inviteDelivery, invitationOptions);
  app = registerEventRoutes(app, db, sessions, clock);
  app = registerAttendanceRoutes(app, db, sessions, clock);
  app = registerDutyRoutes(app, db, sessions, clock);
  if (exposeCalendarFeeds) app = registerCalendarFeedRoutes(app, db, sessions, clock);

  if (!developmentSignIn) return app;

  return app
    .post("/api/dev/sign-in", async (c) => {
      // No body → the default development adult (the historical behavior). A
      // body may ONLY select a persona from the bounded allowlist; anything
      // else keeps the historical generic rejection, so this endpoint can
      // never mint an arbitrary identity.
      const persona = devPersonaFromBody(c.req.body);
      if (persona === undefined) return c.json({ error: "request body is not allowed" }, 400);

      const identity = await devPersonaProvider.resolveAdult(db, {
        provider: "dev-persona",
        subject: persona,
      });
      if (identity === undefined) return c.json({ error: "request body is not allowed" }, 400);

      const session = await sessions.create(identity.account.id, DEV_SESSION_TTL_MS);

      return {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Set-Cookie": developmentSessionCookie(session.token),
        },
        body: JSON.stringify(identity),
      };
    })
    .get("/api/dev/session", async (c) => {
      const identity = await authenticatedAdult(db, sessions, c.header("cookie"));

      return identity === undefined
        ? c.json({ error: "authentication required" }, 401)
        : c.json(identity);
    });
}

export interface ApplicationOptions {
  readonly sql: import("@lesto/db").SqlDatabase;
  readonly db: Db;
  readonly sessions: Sessions;
  readonly clock: import("./application-contracts").Clock;
  readonly mode: "development" | "staging" | "production";
  readonly developmentSignIn: boolean;
  readonly inviteDelivery: InviteDeliverer;
  readonly exposeCalendarFeeds?: boolean;
  readonly appleVerifier?: import("./application-contracts").AppleIdentityVerifier;
  readonly invitationCipher?: InvitationPayloadCipher;
  readonly emailSignIn?: EmailSignInDelivery;
  readonly dialect?: Dialect;
  readonly lessons?: LessonOptions;
  readonly lessonRequestDelivery?: LessonRequestDelivery;
  /** The current request's `ctx.waitUntil` in a Worker; unset, a request waits for its first send. */
  readonly currentAfterResponse?: CurrentAfterResponse;
  readonly inlineSendTimeoutMs?: number;
  /** The `POST /book` limit; without it, the token bucket in the SQL rate-limit store. */
  readonly bookingPostLimit?: Handler;
}
export const applicationMigrations = [
  createIdentity,
  createTeamsAndSeasons,
  createRoster,
  createInvitations,
  createEvents,
  createCalendarFeeds,
  createDuties,
  createAuthenticationSchema,
  createInvitationRecipientBinding,
  createInvitationOutbox,
  createEventCreationReceipts,
  createLessonAnswers,
  addSeasonLessonAgeBand,
  createSkillEvents,
  createEmailSignInSchema,
  addOutboxQueuedBy,
  createLessonRequests,
  addRosterNameKeys,
  createBatchGuard,
  createOrganizations,
  addSignInClaimMarkers,
  addCalendarFeedOneActiveIndex,
  addInvitationAcceptMarkers,
  moveLessonRequestEmailToRows,
  moveInvitationEmailToRows,
];
/** Pure composition: callers own service lifecycle and provider selection. */
function registerLessonSurface(app: Lesto, options: ApplicationOptions): Lesto {
  if (options.lessons?.enabled !== true) return app;
  const services = lessonServices(options.db, options.clock, options.lessons);
  return registerSkillCardRoutes(
    registerLessonMediaRoutes(
      registerLessonRoutes(app, options.sessions, services),
      options.sessions,
      services,
      options.lessons.mediaFetch,
    ),
    options.sessions,
    services,
  );
}

export function createApplication(options: ApplicationOptions) {
  if (options.mode !== "development" && options.developmentSignIn) {
    throw new Error("Development authentication requires development mode.");
  }
  if ((options.sessions.mode === "development") !== (options.mode === "development")) {
    throw new Error("Session services must match the application environment.");
  }
  const dialect = options.dialect === undefined ? {} : { dialect: options.dialect };
  const inlineSendTimeout =
    options.inlineSendTimeoutMs === undefined
      ? {}
      : { inlineSendTimeoutMs: options.inlineSendTimeoutMs };
  const currentAfterResponse =
    options.currentAfterResponse === undefined
      ? {}
      : { currentAfterResponse: options.currentAfterResponse };
  const invitationEmail =
    options.invitationCipher === undefined
      ? undefined
      : createInvitationEmail({
          sql: options.sql,
          ...dialect,
          ...inlineSendTimeout,
          deliverer: options.inviteDelivery,
          cipher: options.invitationCipher,
          clock: options.clock,
          onDeliveryError: () =>
            console.error(JSON.stringify({ level: "error", event: "invitation.delivery_error" })),
          onEmailFailed: (invitationId) =>
            console.error(
              JSON.stringify({
                level: "error",
                event: "invitation.email_failed",
                invitation_id: invitationId,
              }),
            ),
        });
  const lessonRequests = createLessonRequestOperations({
    sql: options.sql,
    ...dialect,
    ...inlineSendTimeout,
    clock: options.clock,
    ...(options.lessonRequestDelivery === undefined
      ? {}
      : { delivery: options.lessonRequestDelivery }),
    onDeliveryError: () =>
      console.error(JSON.stringify({ level: "error", event: "lesson_request.delivery_error" })),
    onEmailFailed: (lessonRequestId) =>
      console.error(
        JSON.stringify({
          level: "error",
          event: "lesson_request.email_failed",
          lesson_request_id: lessonRequestId,
        }),
      ),
  });
  const domainApp = buildApp(
    options.db,
    options.sessions,
    options.developmentSignIn,
    options.inviteDelivery,
    options.clock,
    options.exposeCalendarFeeds ?? options.mode === "development",
    {
      clock: options.clock,
      ...(invitationEmail === undefined ? {} : { email: invitationEmail }),
      ...currentAfterResponse,
      verifiedEmails: verifiedRecipientEmails,
    },
  );
  const config: LestoAppConfig = {
    db: options.sql,
    app: registerErasureRoutes(
      registerEmailSignInRoutes(
        registerSessionRoutes(
          registerLessonSurface(domainApp, options),
          createAuthentication({
            db: options.db,
            sessions: options.sessions,
            clock: options.clock,
            secureCookies: options.mode !== "development",
            ...(options.appleVerifier === undefined
              ? {}
              : { appleVerifier: options.appleVerifier }),
          }),
        ),
        createEmailSignIn({
          db: options.db,
          sessions: options.sessions,
          clock: options.clock,
          secureCookies: options.mode !== "development",
          ...(options.emailSignIn === undefined ? {} : { delivery: options.emailSignIn }),
        }),
      ),
      { db: options.db, sql: options.sql, sessions: options.sessions, clock: options.clock },
    ),
    migrations: applicationMigrations,
    ...dialect,
    secure: { originCheck: {} },
    ui: { dialect: "preact", css: "app/styles/app.css" },
  };
  return {
    config,
    services: { db: options.db, sessions: options.sessions, clock: options.clock },
    invitationEmail,
    lessonRequests,
    coachBooking: {
      requests: lessonRequests,
      ...currentAfterResponse,
      postLimit: options.bookingPostLimit ?? bookingPostRateLimit({ sql: options.sql, ...dialect }),
    } satisfies CoachBookingServices,
  };
}
