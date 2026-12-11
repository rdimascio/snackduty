import type { SessionService as Sessions } from "../app/lib/server/application-contracts";
import { createDb } from "@lesto/db";
import type { Db, SqlDatabase } from "@lesto/db";
import { openPostgres } from "@lesto/pg";
import { createApp } from "@lesto/kernel";
import type { App, LestoAppConfig } from "@lesto/kernel";

import type { AppleIdentityVerifier, Clock } from "../app/lib/server/application-contracts";
import { createApplication } from "../app/lib/server/composition";
import { identityServices } from "../app/lib/server/identity";
import { createAppleIdentityVerifier } from "../app/lib/server/apple-identity";
import type { InvitationEmail, InvitationPayloadCipher } from "../app/lib/server/invitation-sends";
import type { InviteDeliverer } from "../app/lib/server/invite-delivery";
import { verifiedRecipientEmails } from "../app/lib/server/authentication";
import type { EmailTransport } from "../app/lib/server/email";
import { emailInviteDeliverer } from "../app/lib/server/invite-email";
import type { LessonRequestOperations } from "../app/coach/lesson-requests";
import type { RuntimeConfiguration } from "./config";
import { openRuntimeDatabase } from "./database";
import type { RuntimeDatabase, RuntimeDatabaseTarget } from "./database";
import { unavailableInviteDeliverer } from "./delivery";
import { remoteSafetyPolicy } from "./surface";
import { registerRuntimePages, withBrandPolicy, withRuntimeAssets } from "./web-surface";
import { tenantResolver } from "../app/tenant/tenant";
import { withRuntimeRelease } from "./release";

export interface RuntimeApplicationAdapters {
  readonly clock?: Clock;
  readonly openDatabase?: (target: RuntimeDatabaseTarget) => Promise<RuntimeDatabase>;
  readonly createKernelApplication?: (config: LestoAppConfig) => Promise<App>;
  readonly inviteDelivery?: InviteDeliverer;
  readonly emailTransport?: EmailTransport;
  readonly appleVerifier?: AppleIdentityVerifier;
  readonly invitationCipher?: InvitationPayloadCipher;
}

export interface RuntimeApplication {
  readonly app: App;
  readonly db: Db;
  readonly sql: SqlDatabase;
  readonly sessions: Sessions;
  readonly migrationsApplied: readonly string[];
  readonly invitationEmail: InvitationEmail | undefined;
  readonly lessonRequests: LessonRequestOperations;
  close(): Promise<void>;
}

function runtimeDatabaseTarget(configuration: RuntimeConfiguration): RuntimeDatabaseTarget {
  return configuration.databaseDialect === "postgres"
    ? {
        dialect: "postgres",
        connectionString: configuration.databaseUrl,
        maxConnections: configuration.databasePoolMax,
      }
    : { dialect: "sqlite", path: configuration.databasePath };
}

export async function openRuntimeApplication(
  configuration: RuntimeConfiguration,
  adapters: RuntimeApplicationAdapters = {},
): Promise<RuntimeApplication> {
  const target = runtimeDatabaseTarget(configuration);
  const openDatabase =
    adapters.openDatabase ??
    ((requested: RuntimeDatabaseTarget) =>
      openRuntimeDatabase(
        requested,
        requested.dialect === "postgres"
          ? { openPostgres: (configuration) => openPostgres(configuration) }
          : {},
      ));
  const database = await openDatabase(target);
  if (database.dialect !== target.dialect) {
    await database.close();
    throw new Error("Runtime database opener returned a different SQL dialect than requested.");
  }
  let closed = false;

  const close = async () => {
    if (closed) return;
    closed = true;
    await database.close();
  };

  try {
    const clock = adapters.clock ?? Date.now;
    const { sessions } = await identityServices(database.sql, { mode: "verified", clock });
    const db = createDb(database.sql, { dialect: database.dialect });
    const emailInviteDelivery =
      adapters.emailTransport === undefined
        ? undefined
        : emailInviteDeliverer({
            transport: adapters.emailTransport,
            publicBaseUrl: configuration.publicBaseUrl,
            recipientEmails: (recipient) =>
              recipient.kind === "verified_email"
                ? Promise.resolve([recipient.email])
                : verifiedRecipientEmails(db, recipient.personId),
          });
    const configuredInviteDelivery = adapters.inviteDelivery ?? emailInviteDelivery;
    const inviteDelivery = configuredInviteDelivery ?? unavailableInviteDeliverer();
    const appleVerifier =
      adapters.appleVerifier ??
      (configuration.appleClientId === undefined
        ? undefined
        : createAppleIdentityVerifier({ audience: configuration.appleClientId, clock }));
    const application = createApplication({
      sql: database.sql,
      db,
      sessions,
      clock,
      mode: configuration.mode,
      dialect: database.dialect,
      developmentSignIn: false,
      inviteDelivery,
      exposeCalendarFeeds: configuration.upstreamCredentialPathLoggingSafe,
      ...(appleVerifier === undefined ? {} : { appleVerifier }),
      ...(adapters.emailTransport === undefined
        ? {}
        : {
            emailSignIn: {
              transport: adapters.emailTransport,
              publicBaseUrl: configuration.publicBaseUrl,
            },
          }),
      ...(adapters.invitationCipher === undefined
        ? {}
        : { invitationCipher: adapters.invitationCipher }),
      ...(adapters.emailTransport === undefined || configuration.coachRequestTo === undefined
        ? {}
        : {
            lessonRequestDelivery: {
              transport: adapters.emailTransport,
              to: configuration.coachRequestTo,
            },
          }),
    });
    const tenants = tenantResolver(db);
    await registerRuntimePages(
      application.config.app,
      application.coachBooking,
      tenants,
      configuration.publicBaseUrl,
    );
    const kernel = await (adapters.createKernelApplication ?? createApp)({
      ...application.config,
      dialect: database.dialect,
    });
    const app = withBrandPolicy(
      remoteSafetyPolicy(withRuntimeRelease(withRuntimeAssets(kernel), configuration.release), {
        invitationDeliveryAvailable:
          configuredInviteDelivery !== undefined && application.invitationEmail !== undefined,
        upstreamCredentialPathLoggingSafe: configuration.upstreamCredentialPathLoggingSafe,
      }),
      tenants,
    );

    return {
      app,
      db,
      sql: database.sql,
      sessions,
      migrationsApplied: kernel.migrationsApplied,
      invitationEmail: application.invitationEmail,
      lessonRequests: application.lessonRequests,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
