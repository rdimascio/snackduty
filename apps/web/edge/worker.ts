import { AsyncLocalStorage } from "node:async_hooks";

import { d1ToSqlDatabase, toFetchHandler, withAssets } from "@lesto/cloudflare";
import type { AssetExecutionContext } from "@lesto/cloudflare";
import { createDb } from "@lesto/db";
import type { Db, SqlDatabase } from "@lesto/db";
import { createApp, secureStack } from "@lesto/kernel";
import type { App } from "@lesto/kernel";
import { fromRequestMiddleware, runPipeline } from "@lesto/web";
import type { LestoResponse, Middleware } from "@lesto/web";

import { STATIC_HOST_ORGANIZATIONS, hostName, staticModulesForHost } from "../app/brand/brand";
import { bookingClientKey } from "../app/coach/booking-rate-limit";
import { reelLessonCatalog } from "../app/lessons/catalog";
import type { LessonCatalog } from "../app/lessons/catalog";
import { logAccessLine, redactingLogRequest } from "../app/lib/server/access-log";
import { createAppleIdentityVerifier } from "../app/lib/server/apple-identity";
import type { Clock } from "../app/lib/server/application-contracts";
import { verifiedRecipientEmails } from "../app/lib/server/authentication";
import { cloudflareEmailTransport } from "../app/lib/server/cloudflare-email";
import { createApplication } from "../app/lib/server/composition";
import type { AfterResponse } from "../app/lib/server/email-status";
import { identityServices } from "../app/lib/server/identity";
import { aesGcmInvitationPayloadCipher } from "../app/lib/server/invitation-sends";
import { emailInviteDeliverer } from "../app/lib/server/invite-email";
import type { OrganizationModule } from "../app/lib/server/organizations";
import { retryPendingEmail } from "../app/lib/server/scheduled-email";
import type { PendingEmailSenders } from "../app/lib/server/scheduled-email";
import { withModulesPolicy } from "../app/server/content-security-policy";
import { resolveTenant, tenantResolver } from "../app/tenant/tenant";
import { registerSurfacePages } from "../runtime/surface-pages";
import { remoteSafetyPolicy } from "../runtime/surface";
import { workerConfiguration } from "./config";
import type { WorkerConfiguration, WorkerEnv } from "./config";
import { edgePageSources } from "./pages";
import { bindingRateLimit, clientIpKey } from "./rate-limit";

/** The slice of Cloudflare's `ExecutionContext` the Worker uses. */
export interface WorkerExecutionContext extends AssetExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

/** The slice of Cloudflare's `ScheduledController` the Worker uses. */
export interface WorkerScheduledController {
  readonly cron: string;
  readonly scheduledTime: number;
}

export interface EdgeWorkerOptions {
  /** Defaults to the D1 binding `env.DB`; a test passes a SQLite handle. */
  readonly openSql?: (env: WorkerEnv) => SqlDatabase;
  readonly clock?: Clock;
  /** Defaults to the live Reel catalog; a test passes a static one so it never reaches the network. */
  readonly lessonCatalog?: LessonCatalog;
}

export interface EdgeWorker {
  fetch(request: Request, env: WorkerEnv, ctx: WorkerExecutionContext): Promise<Response>;
  scheduled(
    controller: WorkerScheduledController,
    env: WorkerEnv,
    ctx: WorkerExecutionContext,
  ): Promise<void>;
}

type FetchHandler = (request: Request, ctx?: AssetExecutionContext) => Promise<Response>;

interface EdgeApplication {
  readonly db: Db;
  readonly serve: FetchHandler;
  readonly unknownHost: FetchHandler;
  readonly tenantUnavailable: FetchHandler;
  readonly senders: PendingEmailSenders;
  readonly clock: Clock;
}

const UNKNOWN_HOST: LestoResponse = {
  status: 404,
  headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  body: "Not Found",
};

const TENANT_READ_RETRY_SECONDS = 30;

const TENANT_UNAVAILABLE: LestoResponse = {
  status: 503,
  headers: {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "retry-after": String(TENANT_READ_RETRY_SECONDS),
  },
  body: "Service Unavailable",
};

const BOOT_FAILED_STATUS = 503;

const TENANT_RESOLVE_FAILED = JSON.stringify({ level: "error", event: "tenant.resolve_failed" });

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

function errorNames(error: unknown): readonly string[] | undefined {
  if (typeof error !== "object" || error === null || !("names" in error)) return undefined;
  return Array.isArray(error.names) ? error.names.map(String) : undefined;
}

/** Codes and config names only; an error message can echo SQL values or an address. */
function logFailure(event: string, error: unknown): void {
  const code = errorCode(error);
  const names = errorNames(error);
  console.error(
    JSON.stringify({
      level: "error",
      event,
      ...(code === undefined ? {} : { code }),
      ...(names === undefined ? {} : { names }),
    }),
  );
}

/** The kernel's `rateLimit → originCheck` order, with the limit counted by a binding. */
function withRequestSecurity(app: App, middleware: readonly Middleware[]): App {
  return {
    migrationsApplied: app.migrationsApplied,
    handle: (method, path, options) =>
      runPipeline(
        middleware,
        {
          method,
          path,
          params: {},
          query: options?.query ?? {},
          headers: options?.headers ?? {},
          body: options?.body,
        },
        () => app.handle(method, path, options),
      ) as Promise<LestoResponse>,
  };
}

function emailDelivery(env: WorkerEnv, configuration: WorkerConfiguration, db: Db) {
  const transport = cloudflareEmailTransport({ binding: env.EMAIL, from: configuration.emailFrom });
  const inviteDelivery = emailInviteDeliverer({
    transport,
    publicBaseUrl: configuration.publicBaseUrl,
    recipientEmails: (recipient) =>
      recipient.kind === "verified_email"
        ? Promise.resolve([recipient.email])
        : verifiedRecipientEmails(db, recipient.personId),
  });
  return { transport, inviteDelivery };
}

async function buildEdgeApplication(
  env: WorkerEnv,
  options: EdgeWorkerOptions,
  afterResponse: AsyncLocalStorage<AfterResponse>,
): Promise<EdgeApplication> {
  const configuration = workerConfiguration(env);
  const clock = options.clock ?? Date.now;
  const sql = options.openSql?.(env) ?? d1ToSqlDatabase(env.DB);
  const { sessions } = await identityServices(sql, {
    mode: "verified",
    clock,
    installSchema: false,
  });
  const db = createDb(sql, { dialect: "sqlite" });
  const { transport, inviteDelivery } = emailDelivery(env, configuration, db);
  const application = createApplication({
    sql,
    db,
    sessions,
    clock,
    mode: configuration.mode,
    dialect: "sqlite",
    developmentSignIn: false,
    inviteDelivery,
    exposeCalendarFeeds: configuration.upstreamCredentialPathLoggingSafe,
    lessons: {
      enabled: configuration.lessons,
      catalog: options.lessonCatalog ?? reelLessonCatalog({ clock }),
    },
    invitationCipher: aesGcmInvitationPayloadCipher(configuration.invitationKey),
    emailSignIn: { transport, publicBaseUrl: configuration.publicBaseUrl },
    currentAfterResponse: () => afterResponse.getStore(),
    bookingPostLimit: fromRequestMiddleware(
      bindingRateLimit(env.BOOKING_LIMITER, bookingClientKey),
    ),
    ...(configuration.appleClientId === undefined
      ? {}
      : {
          appleVerifier: createAppleIdentityVerifier({
            audience: configuration.appleClientId,
            clock,
          }),
        }),
    ...(configuration.coachRequestTo === undefined
      ? {}
      : { lessonRequestDelivery: { transport, to: configuration.coachRequestTo } }),
  });
  const tenants = tenantResolver(db);
  registerSurfacePages(
    application.config.app,
    edgePageSources,
    configuration.publicBaseUrl,
    application.coachBooking,
    tenants,
  );
  const { secure, ...config } = application.config;
  const kernel = await createApp({ ...config, migrations: "skip", durable: false, secure: false });
  const browserSecurity = secure === undefined || secure === false ? [] : secureStack(secure);
  const app = remoteSafetyPolicy(
    withRequestSecurity(kernel, [
      bindingRateLimit(env.REQUEST_LIMITER, clientIpKey),
      ...browserSecurity,
    ]),
    {
      invitationDeliveryAvailable: application.invitationEmail !== undefined,
      upstreamCredentialPathLoggingSafe: configuration.upstreamCredentialPathLoggingSafe,
    },
  );
  const logRequest = redactingLogRequest(logAccessLine);
  return {
    db,
    serve: withAssets(
      env.ASSETS,
      toFetchHandler((method, path, request) => app.handle(method, path, request), { logRequest }),
    ),
    unknownHost: toFetchHandler(() => Promise.resolve(UNKNOWN_HOST), { logRequest }),
    tenantUnavailable: toFetchHandler(() => Promise.resolve(TENANT_UNAVAILABLE), { logRequest }),
    senders: {
      lessonRequests: application.lessonRequests,
      invitationEmail: application.invitationEmail,
    },
    clock,
  };
}

type HostLookup =
  | { readonly kind: "tenant"; readonly modules: readonly OrganizationModule[] }
  | { readonly kind: "unknown" }
  | { readonly kind: "unavailable" };

/**
 * A failed read serves a seeded host from the static map, which is what the
 * app router falls back to as well. Any other host cannot be told apart from
 * an unknown one without the read, so it is unavailable, not unknown.
 */
async function lookUpHost(db: Db, host: string | undefined): Promise<HostLookup> {
  let modules: readonly OrganizationModule[] | undefined;
  try {
    modules = (await resolveTenant(db, host))?.modules;
  } catch {
    console.error(TENANT_RESOLVE_FAILED);
    return STATIC_HOST_ORGANIZATIONS.has(hostName(host))
      ? { kind: "tenant", modules: staticModulesForHost(host) }
      : { kind: "unavailable" };
  }
  return modules === undefined ? { kind: "unknown" } : { kind: "tenant", modules };
}

async function serveRequest(
  edge: EdgeApplication,
  request: Request,
  ctx: WorkerExecutionContext,
): Promise<Response> {
  const host = request.headers.get("host") ?? undefined;
  const lookup = await lookUpHost(edge.db, host);
  switch (lookup.kind) {
    case "tenant":
      return withModulesPolicy(await edge.serve(request, ctx), lookup.modules);
    case "unknown":
      return withModulesPolicy(await edge.unknownHost(request, ctx), staticModulesForHost(host));
    case "unavailable":
      return withModulesPolicy(
        await edge.tenantUnavailable(request, ctx),
        staticModulesForHost(host),
      );
  }
}

/** One app per isolate, built from `env` on the first request or Cron run. */
export function createEdgeWorker(options: EdgeWorkerOptions = {}): EdgeWorker {
  const afterResponse = new AsyncLocalStorage<AfterResponse>();
  let building: Promise<EdgeApplication> | undefined;

  function edgeFor(env: WorkerEnv): Promise<EdgeApplication> {
    building ??= buildEdgeApplication(env, options, afterResponse).catch((error: unknown) => {
      building = undefined;
      throw error;
    });
    return building;
  }

  return {
    async fetch(request, env, ctx) {
      let edge: EdgeApplication;
      try {
        edge = await edgeFor(env);
      } catch (error) {
        logFailure("worker.boot_failed", error);
        return new Response("Service Unavailable", {
          status: BOOT_FAILED_STATUS,
          headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
        });
      }
      const waitUntil: AfterResponse = (work) => ctx.waitUntil(work);
      return afterResponse.run(waitUntil, () => serveRequest(edge, request, ctx));
    },

    scheduled(_controller, env, ctx) {
      const run = edgeFor(env)
        .then(async (edge) => {
          const report = await retryPendingEmail(edge.senders, edge.clock());
          console.log(
            JSON.stringify({
              level: "info",
              event: "email.retry",
              lesson_requests: report.lessonRequests,
              invitations: report.invitations,
            }),
          );
        })
        .catch((error: unknown) => {
          logFailure("email.retry_failed", error);
          throw error;
        });
      ctx.waitUntil(run);
      return Promise.resolve();
    },
  };
}
