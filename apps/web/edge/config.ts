import type { AssetFetcher, D1Database } from "@lesto/cloudflare";
import { z } from "zod";

import type { SendEmailBinding } from "../app/lib/server/cloudflare-email";
import {
  INVITATION_KEY_NAME,
  RuntimeConfigurationError,
  coachRequestTo,
  explicitBoolean,
  invitationKeyBytes,
  publicBaseUrl,
  runtimeMode,
} from "../runtime/config";
import type { RemoteRuntimeMode } from "../runtime/config";

/** The Workers rate-limit binding (`ratelimits` in `wrangler.jsonc`), narrowed to the call this app makes. */
export interface RateLimitBinding {
  limit(options: { readonly key: string }): Promise<{ readonly success: boolean }>;
}

/** Every binding, var and secret the Worker reads. `wrangler.jsonc` declares the bindings and vars. */
export interface WorkerEnv {
  readonly DB: D1Database;
  readonly ASSETS: AssetFetcher;
  readonly EMAIL: SendEmailBinding;
  readonly REQUEST_LIMITER: RateLimitBinding;
  readonly BOOKING_LIMITER: RateLimitBinding;
  readonly SNACKDAY_RUNTIME_MODE?: string;
  readonly SNACKDAY_PUBLIC_BASE_URL?: string;
  readonly SNACKDAY_EMAIL_FROM?: string;
  readonly SNACKDAY_COACH_REQUEST_TO?: string;
  readonly SNACKDAY_APPLE_CLIENT_ID?: string;
  readonly SNACKDAY_UPSTREAM_CREDENTIAL_PATH_LOGGING_SAFE?: string;
  readonly SNACKDAY_LESSONS?: string;
  readonly SNACKDAY_INVITATION_OUTBOX_KEY?: string;
}

export interface WorkerConfiguration {
  readonly mode: RemoteRuntimeMode;
  readonly publicBaseUrl: URL;
  readonly emailFrom: string;
  readonly invitationKey: Uint8Array;
  readonly coachRequestTo?: string;
  readonly appleClientId?: string;
  readonly upstreamCredentialPathLoggingSafe: boolean;
  readonly lessons: boolean;
}

export const WORKER_CONFIGURATION_INVALID = "WORKER_CONFIGURATION_INVALID";

/** Names only: a bad value never reaches the message, so a secret cannot reach a log. */
export class WorkerConfigurationError extends Error {
  readonly code = WORKER_CONFIGURATION_INVALID;
  readonly names: readonly string[];

  constructor(names: readonly string[]) {
    super(`Worker configuration is missing or invalid: ${names.join(", ")}.`);
    this.names = names;
  }
}

const VAR_NAMES = {
  mode: "SNACKDAY_RUNTIME_MODE",
  publicBaseUrl: "SNACKDAY_PUBLIC_BASE_URL",
  emailFrom: "SNACKDAY_EMAIL_FROM",
  coachRequestTo: "SNACKDAY_COACH_REQUEST_TO",
  appleClientId: "SNACKDAY_APPLE_CLIENT_ID",
  upstreamCredentialPathLoggingSafe: "SNACKDAY_UPSTREAM_CREDENTIAL_PATH_LOGGING_SAFE",
  lessons: "SNACKDAY_LESSONS",
} as const;

const BINDING_NAMES = ["DB", "ASSETS", "EMAIL", "REQUEST_LIMITER", "BOOKING_LIMITER"] as const;

type EnvironmentText = Readonly<Record<string, string | undefined>>;

function text(env: WorkerEnv): EnvironmentText {
  return {
    [VAR_NAMES.mode]: env.SNACKDAY_RUNTIME_MODE,
    [VAR_NAMES.publicBaseUrl]: env.SNACKDAY_PUBLIC_BASE_URL,
    [VAR_NAMES.emailFrom]: env.SNACKDAY_EMAIL_FROM,
    [VAR_NAMES.coachRequestTo]: env.SNACKDAY_COACH_REQUEST_TO,
    [VAR_NAMES.appleClientId]: env.SNACKDAY_APPLE_CLIENT_ID,
    [VAR_NAMES.upstreamCredentialPathLoggingSafe]:
      env.SNACKDAY_UPSTREAM_CREDENTIAL_PATH_LOGGING_SAFE,
    [VAR_NAMES.lessons]: env.SNACKDAY_LESSONS,
    [INVITATION_KEY_NAME]: env.SNACKDAY_INVITATION_OUTBOX_KEY,
  };
}

function present(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
}

/** Collects every bad name before failing, so one deploy fix covers them all. */
class NameCollector {
  readonly names: string[] = [];

  required<T>(name: string, value: string | undefined, parse: (value: string) => T): T | undefined {
    const given = present(value);
    if (given === undefined) {
      this.names.push(name);
      return undefined;
    }
    return this.parsed(name, () => parse(given));
  }

  parsed<T>(name: string, parse: () => T): T | undefined {
    try {
      return parse();
    } catch (error) {
      if (!(error instanceof RuntimeConfigurationError)) throw error;
      this.names.push(name);
      return undefined;
    }
  }
}

/** RFC 2606 reserves this top-level domain so it never resolves; the committed placeholders use it. */
const UNDELIVERABLE_DOMAIN_SUFFIX = ".invalid";

function deliverableAddress(value: string): string {
  if (value.toLowerCase().endsWith(UNDELIVERABLE_DOMAIN_SUFFIX)) {
    throw new RuntimeConfigurationError("an address that cannot receive mail");
  }
  return value;
}

function emailAddress(value: string): string {
  if (!z.email().safeParse(value).success) {
    throw new RuntimeConfigurationError("not one email address");
  }
  return deliverableAddress(value);
}

function deliverableCoachRequestTo(vars: EnvironmentText): string | undefined {
  const to = coachRequestTo(vars);
  return to === undefined ? undefined : deliverableAddress(to);
}

/** The typed Worker configuration, or a {@link WorkerConfigurationError} naming every bad entry. */
export function workerConfiguration(env: WorkerEnv): WorkerConfiguration {
  const vars = text(env);
  const collector = new NameCollector();
  const missingBindings = BINDING_NAMES.filter((name) => env[name] === undefined);
  collector.names.push(...missingBindings);
  const mode = collector.required(VAR_NAMES.mode, vars[VAR_NAMES.mode], runtimeMode);
  const baseUrl = collector.required(
    VAR_NAMES.publicBaseUrl,
    vars[VAR_NAMES.publicBaseUrl],
    publicBaseUrl,
  );
  const emailFrom = collector.required(
    VAR_NAMES.emailFrom,
    vars[VAR_NAMES.emailFrom],
    emailAddress,
  );
  const invitationKey = collector.required(
    INVITATION_KEY_NAME,
    vars[INVITATION_KEY_NAME],
    invitationKeyBytes,
  );
  const coachTo = collector.parsed(VAR_NAMES.coachRequestTo, () => deliverableCoachRequestTo(vars));
  const loggingSafe = collector.parsed(VAR_NAMES.upstreamCredentialPathLoggingSafe, () =>
    explicitBoolean(
      vars[VAR_NAMES.upstreamCredentialPathLoggingSafe],
      VAR_NAMES.upstreamCredentialPathLoggingSafe,
    ),
  );
  const lessons = collector.parsed(VAR_NAMES.lessons, () =>
    explicitBoolean(vars[VAR_NAMES.lessons], VAR_NAMES.lessons),
  );
  const appleClientId = present(vars[VAR_NAMES.appleClientId]);
  if (
    collector.names.length > 0 ||
    mode === undefined ||
    baseUrl === undefined ||
    emailFrom === undefined ||
    invitationKey === undefined ||
    loggingSafe === undefined ||
    lessons === undefined
  ) {
    throw new WorkerConfigurationError(collector.names);
  }
  return {
    mode,
    publicBaseUrl: baseUrl,
    emailFrom,
    invitationKey,
    upstreamCredentialPathLoggingSafe: loggingSafe,
    lessons,
    ...(coachTo === undefined ? {} : { coachRequestTo: coachTo }),
    ...(appleClientId === undefined ? {} : { appleClientId }),
  };
}
