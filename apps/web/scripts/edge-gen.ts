import { writeFile } from "node:fs/promises";

import { generatedEdgeModules, staleEdgeModules } from "../edge/manifest-source";

const CHECK_FLAG = "--check";

if (process.argv.includes(CHECK_FLAG)) {
  const stale = await staleEdgeModules();
  if (stale.length > 0) {
    console.error(`Stale generated modules (run \`bun run edge:gen\`): ${stale.join(", ")}`);
    process.exit(1);
  }
  console.log("edge modules are current");
} else {
  for (const module of await generatedEdgeModules()) {
    await writeFile(module.path, module.source);
    console.log(`wrote ${module.path}`);
  }
}
