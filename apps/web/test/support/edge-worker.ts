import type { AssetFetcher, D1Database } from "@lesto/cloudflare";
import type { SqlDatabase } from "@lesto/db";
import { openSqlite } from "@lesto/runtime";

import { staticLessonCatalog } from "../../app/lessons/catalog";
import type { LessonCatalog } from "../../app/lessons/catalog";
import type { CloudflareEmailMessage } from "../../app/lib/server/cloudflare-email";
import type { RateLimitBinding, WorkerEnv } from "../../edge/config";
import { migrateWorkerDatabase } from "../../edge/migrate";
import { createEdgeWorker } from "../../edge/worker";
import type { EdgeWorker, WorkerExecutionContext } from "../../edge/worker";
import { TEST_VARS } from "./worker-vars";

export const MISSING_ASSETS: AssetFetcher = {
  fetch: () => Promise.resolve(new Response("", { status: 404 })),
};

const UNUSED_D1: D1Database = {
  prepare: () => {
    throw new Error("The edge fixture serves SQLite; it never reads env.DB.");
  },
  batch: () => Promise.reject(new Error("The edge fixture serves SQLite; it never reads env.DB.")),
};

/** Counts calls per key and refuses every call past `limit`, like one location of the binding. */
export function countingLimiter(limit: number): RateLimitBinding & {
  readonly keys: () => readonly string[];
} {
  const counts = new Map<string, number>();
  return {
    limit({ key }) {
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      return Promise.resolve({ success: count <= limit });
    },
    keys: () => [...counts.keys()],
  };
}

export interface EdgeFixture {
  readonly worker: EdgeWorker;
  readonly env: WorkerEnv;
  readonly sql: SqlDatabase;
  readonly sent: readonly CloudflareEmailMessage[];
  readonly bookingLimiter: ReturnType<typeof countingLimiter>;
  fetch(host: string, path: string, init?: RequestInit): Promise<Response>;
  /** Every promise handed to `ctx.waitUntil` so far, settled. */
  settled(): Promise<unknown>;
  close(): void;
}

export interface EdgeFixtureOptions {
  readonly assets?: AssetFetcher;
  readonly env?: Partial<WorkerEnv>;
  readonly bookingLimit?: number;
  /** Wraps the migrated SQLite handle the Worker reads, so a test can fail its reads. */
  readonly wrapSql?: (sql: SqlDatabase) => SqlDatabase;
  readonly lessonCatalog?: LessonCatalog;
}

const GENEROUS_LIMIT = 1_000_000;

/** The Worker entry over a migrated in-memory SQLite database, with fake bindings. */
export async function openEdgeFixture(options: EdgeFixtureOptions = {}): Promise<EdgeFixture> {
  const opened = await openSqlite(":memory:");
  await migrateWorkerDatabase(opened.db);
  const sent: CloudflareEmailMessage[] = [];
  const waiting: Promise<unknown>[] = [];
  const bookingLimiter = countingLimiter(options.bookingLimit ?? GENEROUS_LIMIT);
  const env: WorkerEnv = {
    DB: UNUSED_D1,
    ASSETS: options.assets ?? MISSING_ASSETS,
    EMAIL: {
      send(message) {
        sent.push(message);
        return Promise.resolve({ messageId: `message_${sent.length}` });
      },
    },
    REQUEST_LIMITER: countingLimiter(GENEROUS_LIMIT),
    BOOKING_LIMITER: bookingLimiter,
    ...TEST_VARS,
    ...options.env,
  };
  const ctx: WorkerExecutionContext = {
    waitUntil(promise) {
      waiting.push(promise);
    },
  };
  const served = options.wrapSql?.(opened.db) ?? opened.db;
  const worker = createEdgeWorker({
    openSql: () => served,
    lessonCatalog: options.lessonCatalog ?? staticLessonCatalog([]),
  });
  return {
    worker,
    env,
    sql: opened.db,
    sent,
    bookingLimiter,
    fetch: (host, path, init = {}) =>
      worker.fetch(
        new Request(`https://${host}${path}`, {
          ...init,
          headers: { host, ...Object.fromEntries(new Headers(init.headers)) },
        }),
        env,
        ctx,
      ),
    settled: () => Promise.allSettled(waiting),
    close: () => opened.close(),
  };
}
