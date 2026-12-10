import { installSessionSchema } from "@lesto/auth";
import type { SqlDatabase } from "@lesto/db";
import { Migrator } from "@lesto/migrate";

import { applicationMigrations } from "../app/lib/server/composition";

/**
 * D1 has no interactive transaction, and the Lesto migrator opens one per
 * migration. This handle runs that span's statements straight on D1, so a
 * migration that fails halfway leaves its earlier statements applied and no
 * ledger row: DEPLOY.md takes a Time Travel bookmark first for that case. Only
 * the deploy-time migration script uses it; no request path does.
 */
export function deployMigrationHandle(sql: SqlDatabase): SqlDatabase {
  const handle: SqlDatabase = {
    ...(sql.dialect === undefined ? {} : { dialect: sql.dialect }),
    exec: (text) => sql.exec(text),
    prepare: (text) => sql.prepare(text),
    batch: (statements) => sql.batch(statements),
    transaction: (fn) => fn(handle),
  };
  return handle;
}

/** Creates the session table and applies every pending app migration; returns the versions applied. */
export async function migrateWorkerDatabase(sql: SqlDatabase): Promise<readonly string[]> {
  const handle = deployMigrationHandle(sql);
  await installSessionSchema(handle);
  return new Migrator(handle, applicationMigrations, { dialect: "sqlite" }).migrate();
}
