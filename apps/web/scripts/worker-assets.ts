import { cp, mkdir, readdir, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const WEB_ROOT = new URL("../", import.meta.url);
const BUILD_OUTPUT = fileURLToPath(new URL("out/", WEB_ROOT));
const FONTS = fileURLToPath(new URL("public/fonts/", WEB_ROOT));
const ASSETS = fileURLToPath(new URL("dist/worker-assets/", WEB_ROOT));
const SERVED_FONT_EXTENSION = ".woff2";
const HIDDEN_PREFIX = ".";

async function visibleEntries(directory: string): Promise<string[]> {
  const entries = await readdir(directory);
  return entries.filter((name) => !name.startsWith(HIDDEN_PREFIX));
}

await rm(ASSETS, { recursive: true, force: true });
await mkdir(`${ASSETS}fonts`, { recursive: true });

const built = await visibleEntries(BUILD_OUTPUT).catch(() => []);
if (built.length === 0) {
  console.error("No `lesto build` output in apps/web/out. Run `bun run build` first.");
  process.exit(1);
}
for (const name of built) {
  await cp(`${BUILD_OUTPUT}${name}`, `${ASSETS}${name}`, { recursive: true });
}
const fonts = (await visibleEntries(FONTS)).filter((name) => name.endsWith(SERVED_FONT_EXTENSION));
for (const name of fonts) {
  await cp(`${FONTS}${name}`, `${ASSETS}fonts/${name}`);
}
console.log(`worker assets: ${built.length} build files, ${fonts.length} fonts in ${ASSETS}`);
