/**
 * Email state kept on the row that owns the email (a lesson request, an
 * invitation): `email_status`, `email_attempts`, `email_last_error` and
 * `email_next_attempt_at`. Debugging a send is one SELECT on those columns.
 */

export const EMAIL_PENDING = "pending";
export const EMAIL_SENT = "sent";
export const EMAIL_FAILED = "failed";
/** Invitations only: the invitation stopped waiting for its email (revoked, accepted, expired). */
export const EMAIL_CANCELLED = "cancelled";

/** Sends one row may try before it is marked `failed`. */
export const MAX_EMAIL_ATTEMPTS = 8;
/** Rows one retry run claims at most. */
export const EMAIL_RETRY_BATCH_SIZE = 25;

const FIRST_RETRY_DELAY_MS = 60_000;
const MAX_RETRY_DELAY_MS = 60 * 60_000;

/**
 * When a row that has made `attempts` sends may be claimed again. Writing it
 * with the claim also leases the row: a send that never reports back is
 * retried once the delay has passed.
 */
export function nextEmailAttemptAt(nowMs: number, attempts: number): string {
  const delay = Math.min(FIRST_RETRY_DELAY_MS * 2 ** Math.max(attempts - 1, 0), MAX_RETRY_DELAY_MS);
  return new Date(nowMs + delay).toISOString();
}

export function isLastEmailAttempt(attempts: number): boolean {
  return attempts >= MAX_EMAIL_ATTEMPTS;
}

export function hasEmailAttemptLeft(attempts: number): boolean {
  return attempts < MAX_EMAIL_ATTEMPTS;
}

const STORABLE_ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/u;
export const TYPE_ERROR_CODE = "TypeError";
export const UNKNOWN_ERROR_CODE = "Error";

/**
 * The value-free name of a send failure: the provider's `code`, `TypeError`,
 * or `Error`. Never the message text, which can echo an address.
 */
export function emailErrorCode(error: unknown): string {
  const code =
    typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  if (typeof code === "string" && STORABLE_ERROR_CODE.test(code)) return code;
  if (error instanceof TypeError) return TYPE_ERROR_CODE;
  return UNKNOWN_ERROR_CODE;
}

/** What one retry run did. */
export interface EmailRetryReport {
  readonly claimed: number;
  readonly sent: number;
  readonly failed: number;
}

export type EmailAttemptOutcome = "sent" | "retry" | "failed" | "cancelled" | "skipped";

export function emailRetryReport(outcomes: readonly EmailAttemptOutcome[]): EmailRetryReport {
  return {
    claimed: outcomes.filter((outcome) => outcome !== "skipped").length,
    sent: outcomes.filter((outcome) => outcome === "sent").length,
    failed: outcomes.filter((outcome) => outcome === "failed").length,
  };
}

/** Runs `work` after the response; inside a Worker this is the request's `ctx.waitUntil`. */
export type AfterResponse = (work: Promise<unknown>) => void;

/** The current request's {@link AfterResponse}, or undefined outside a Worker request. */
export type CurrentAfterResponse = () => AfterResponse | undefined;

export interface SendOptions {
  /** Unset: the request waits for the send, at most `inlineSendTimeoutMs`. */
  readonly afterResponse?: AfterResponse | undefined;
}

/** How long a request waits for its own first send before it answers anyway. */
export const INLINE_SEND_TIMEOUT_MS = 5_000;

/** Hands the first send to the request's `afterResponse`, or waits for it at most `timeoutMs`. */
export async function sendAfterCommit(
  sending: Promise<unknown>,
  options: SendOptions,
  timeoutMs: number,
): Promise<void> {
  if (options.afterResponse !== undefined) {
    options.afterResponse(sending);
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    await Promise.race([sending, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}
