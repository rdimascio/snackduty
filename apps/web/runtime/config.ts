import { Buffer } from "node:buffer";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { runtimeRelease } from "./release";
import type { RuntimeRelease } from "./release";

export type RemoteRuntimeMode = "staging" | "production";

interface SharedRuntimeConfiguration {
  readonly mode: RemoteRuntimeMode;
  readonly host: string;
  readonly port: number;
  readonly publicBaseUrl: URL;
  readonly appleClientId?: string;
  readonly coachRequestTo?: string;
  readonly upstreamCredentialPathLoggingSafe: boolean;
  readonly release?: RuntimeRelease;
}

export interface SqliteRuntimeConfiguration extends SharedRuntimeConfiguration {
  readonly databaseDialect?: "sqlite";
  readonly databasePath: string;
}

export interface PostgresRuntimeConfiguration extends SharedRuntimeConfiguration {
  readonly databaseDialect: "postgres";
  readonly databaseUrl: string;
  readonly databasePoolMax: number;
}

export type RuntimeConfiguration = SqliteRuntimeConfiguration | PostgresRuntimeConfiguration;

export type RuntimeEnvironment = Readonly<Record<string, string | undefined>>;

export class RuntimeConfigurationError extends Error {
  readonly code = "RUNTIME_CONFIGURATION_INVALID";
}

export const INVITATION_KEY_NAME = "SNACKDAY_INVITATION_OUTBOX_KEY";

const INVITATION_KEY_BYTES = 32;

/** The AES-GCM key that seals pending invitation emails, from its base64 text. */
export function invitationKeyBytes(encoded: string): Uint8Array {
  const decoded = Buffer.from(encoded, "base64");
  if (decoded.byteLength !== INVITATION_KEY_BYTES || decoded.toString("base64") !== encoded) {
    throw new RuntimeConfigurationError(
      `${INVITATION_KEY_NAME} must be a base64-encoded 32-byte key.`,
    );
  }
  return decoded;
}

function required(environment: RuntimeEnvironment, name: string): string {
  const value = environment[name]?.trim();
  if (value === undefined || value === "") {
    throw new RuntimeConfigurationError(`${name} is required for the remote runtime.`);
  }

  return value;
}

export function runtimeMode(value: string): RemoteRuntimeMode {
  if (value === "staging" || value === "production") return value;

  throw new RuntimeConfigurationError(
    "SNACKDAY_RUNTIME_MODE must be either staging or production.",
  );
}

function databasePath(value: string): string {
  if (value === ":memory:" || !isAbsolute(value)) {
    throw new RuntimeConfigurationError(
      "LESTO_DB must be an absolute path on the remote runtime's persistent volume.",
    );
  }

  return resolve(value);
}

function databaseDialect(value: string | undefined): "sqlite" | "postgres" {
  if (value === undefined || value.trim() === "" || value === "sqlite") return "sqlite";
  if (value === "postgres") return value;

  throw new RuntimeConfigurationError(
    "SNACKDAY_DATABASE_DIALECT must be either sqlite or postgres.",
  );
}

function databaseUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new RuntimeConfigurationError("DATABASE_URL must be a valid PostgreSQL URL.");
  }

  if (
    (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") ||
    parsed.hostname === "" ||
    parsed.pathname === "" ||
    parsed.pathname === "/" ||
    parsed.hash !== "" ||
    parsed.searchParams.getAll("sslmode").length !== 1 ||
    !["require", "verify-ca", "verify-full"].includes(parsed.searchParams.get("sslmode") ?? "")
  ) {
    throw new RuntimeConfigurationError(
      "DATABASE_URL must be a PostgreSQL URL with sslmode=require, verify-ca, or verify-full.",
    );
  }

  return value;
}

function databasePoolMax(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return 10;

  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
    throw new RuntimeConfigurationError(
      "SNACKDAY_DATABASE_POOL_MAX must be an integer between 1 and 100.",
    );
  }

  return parsed;
}

function port(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return 3_000;

  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65_535) {
    throw new RuntimeConfigurationError("PORT must be an integer between 1 and 65535.");
  }

  return parsed;
}

export function publicBaseUrl(value: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new RuntimeConfigurationError("SNACKDAY_PUBLIC_BASE_URL must be a valid HTTPS URL.");
  }

  if (
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/" ||
    parsed.hash !== "" ||
    parsed.search !== ""
  ) {
    throw new RuntimeConfigurationError(
      "SNACKDAY_PUBLIC_BASE_URL must be an HTTPS origin without credentials, query, or fragment.",
    );
  }

  return parsed;
}

export function explicitBoolean(value: string | undefined, name: string): boolean {
  if (value === undefined || value.trim() === "") return false;
  if (value === "true") return true;
  if (value === "false") return false;

  throw new RuntimeConfigurationError(`${name} must be true or false when set.`);
}

function optional(environment: RuntimeEnvironment, name: string): string | undefined {
  const value = environment[name]?.trim();
  return value === undefined || value === "" ? undefined : value;
}

const COACH_REQUEST_TO = "SNACKDAY_COACH_REQUEST_TO";

export function coachRequestTo(environment: RuntimeEnvironment): string | undefined {
  const value = optional(environment, COACH_REQUEST_TO);
  if (value === undefined) return undefined;
  if (!z.email().safeParse(value).success) {
    throw new RuntimeConfigurationError(`${COACH_REQUEST_TO} must be one email address.`);
  }

  return value;
}

export function runtimeConfiguration(environment: RuntimeEnvironment): RuntimeConfiguration {
  if (explicitBoolean(environment["SNACKDAY_DEV_SIGN_IN"], "SNACKDAY_DEV_SIGN_IN")) {
    throw new RuntimeConfigurationError(
      "Development authentication is forbidden in the remote runtime.",
    );
  }
  const release = runtimeRelease(environment);
  const appleClientId = optional(environment, "SNACKDAY_APPLE_CLIENT_ID");
  const coachRequestRecipient = coachRequestTo(environment);
  const shared = {
    ...(coachRequestRecipient === undefined ? {} : { coachRequestTo: coachRequestRecipient }),
    ...(release === undefined ? {} : { release }),
    ...(appleClientId === undefined ? {} : { appleClientId }),
    mode: runtimeMode(required(environment, "SNACKDAY_RUNTIME_MODE")),
    host: environment["HOST"]?.trim() || "0.0.0.0",
    port: port(environment["PORT"]),
    publicBaseUrl: publicBaseUrl(required(environment, "SNACKDAY_PUBLIC_BASE_URL")),
    upstreamCredentialPathLoggingSafe: explicitBoolean(
      environment["SNACKDAY_UPSTREAM_CREDENTIAL_PATH_LOGGING_SAFE"],
      "SNACKDAY_UPSTREAM_CREDENTIAL_PATH_LOGGING_SAFE",
    ),
  };
  const dialect = databaseDialect(environment["SNACKDAY_DATABASE_DIALECT"]);

  return dialect === "postgres"
    ? {
        ...shared,
        databaseDialect: dialect,
        databaseUrl: databaseUrl(required(environment, "DATABASE_URL")),
        databasePoolMax: databasePoolMax(environment["SNACKDAY_DATABASE_POOL_MAX"]),
      }
    : {
        ...shared,
        databaseDialect: dialect,
        databasePath: databasePath(required(environment, "LESTO_DB")),
      };
}
