import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { d1ToSqlDatabase } from "@lesto/cloudflare";
import type { D1Database } from "@lesto/cloudflare";
import { getPlatformProxy, unstable_readConfig } from "wrangler";

import { applicationMigrations } from "../app/lib/server/composition";
import { migrateWorkerDatabase } from "../edge/migrate";

const WEB_ROOT = fileURLToPath(new URL("../", import.meta.url));
const CONFIG_PATH = `${WEB_ROOT}wrangler.jsonc`;
const REMOTE_CONFIG_PATH = `${WEB_ROOT}dist/wrangler.migrate-remote.jsonc`;
const REMOTE_FLAG = "--remote";
/** Migrates an in-memory local D1 and fails unless every migration applies; `worker:proof` uses it. */
const FRESH_FLAG = "--fresh";
const DATABASE_BINDING = "DB";
const REMOTE_COMMAND = "bun run --cwd apps/web d1:migrate -- --remote";

interface MigrationEnv {
  readonly DB: D1Database;
}

/**
 * A config that holds only the D1 binding, marked remote, so the platform
 * proxy reaches the deployed database and nothing else.
 */
async function writeRemoteConfig(): Promise<string> {
  const config = unstable_readConfig({ config: CONFIG_PATH });
  const database = config.d1_databases.find(
    (entry: { readonly binding: string }) => entry.binding === DATABASE_BINDING,
  );
  if (database === undefined) throw new Error(`wrangler.jsonc has no ${DATABASE_BINDING} binding.`);
  await mkdir(`${WEB_ROOT}dist`, { recursive: true });
  await writeFile(
    REMOTE_CONFIG_PATH,
    JSON.stringify(
      {
        name: config.name,
        compatibility_date: config.compatibility_date,
        d1_databases: [{ ...database, remote: true }],
      },
      null,
      2,
    ),
  );
  return REMOTE_CONFIG_PATH;
}

const remote = process.argv.includes(REMOTE_FLAG);
const fresh = !remote && process.argv.includes(FRESH_FLAG);
const proxy = remote
  ? await getPlatformProxy<MigrationEnv>({
      configPath: await writeRemoteConfig(),
      remoteBindings: true,
    })
  : await getPlatformProxy<MigrationEnv>({
      configPath: CONFIG_PATH,
      remoteBindings: false,
      persist: !fresh,
    });

try {
  const applied = await migrateWorkerDatabase(d1ToSqlDatabase(proxy.env.DB));
  const target = remote ? "remote" : fresh ? "fresh in-memory" : "local";
  console.log(
    `${target} D1: ${applied.length} migration(s) applied${
      applied.length === 0 ? "" : `: ${applied.join(", ")}`
    }`,
  );
  if (fresh && applied.length !== applicationMigrations.length) {
    console.error(
      `fresh D1 applied ${applied.length} of ${applicationMigrations.length} migrations`,
    );
    process.exitCode = 1;
  }
  if (!remote && !fresh) {
    console.log(`Remote database (needs \`wrangler login\`, see DEPLOY.md): ${REMOTE_COMMAND}`);
  }
} finally {
  await proxy.dispose();
}
