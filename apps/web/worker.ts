import { createEdgeWorker } from "./edge/worker";

/**
 * The Cloudflare Worker entry (`main` in `wrangler.jsonc`): `fetch` serves every
 * host on the tenant resolver, `scheduled` is the Cron Trigger that retries
 * pending email. The app is built once per isolate from `env`.
 */
export default createEdgeWorker();
