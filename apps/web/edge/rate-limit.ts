import { currentContext } from "@lesto/web";
import type { AnyLestoResponse, LestoRequest, Middleware } from "@lesto/web";

import type { RateLimitBinding } from "./config";

const TOO_MANY_REQUESTS = 429;

const UNKNOWN_CLIENT = "unknown-client";

/** Must equal `simple.period` of every `ratelimits` entry in `wrangler.jsonc`. */
export const RATE_LIMIT_PERIOD_SECONDS = 60;

/** The same 429 the kernel's token-bucket limiter answers, with the binding's period as `Retry-After`. */
export const RATE_LIMITED: AnyLestoResponse = {
  status: TOO_MANY_REQUESTS,
  headers: { "content-type": "text/plain", "Retry-After": String(RATE_LIMIT_PERIOD_SECONDS) },
  body: "Too Many Requests",
};

/** The client IP the edge transport took from `CF-Connecting-IP`, the key the kernel limiter uses. */
export function clientIpKey(): string {
  return currentContext()?.ip ?? UNKNOWN_CLIENT;
}

/** A request limit counted by a Workers rate-limit binding instead of a SQL token bucket. */
export function bindingRateLimit(
  binding: RateLimitBinding,
  keyFor: (request: LestoRequest) => string,
): Middleware {
  return async (request, next) => {
    const { success } = await binding.limit({ key: keyFor(request) });
    return success ? next() : RATE_LIMITED;
  };
}
