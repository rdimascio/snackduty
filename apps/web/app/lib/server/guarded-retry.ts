import { EvidenceChangedError } from "./authorization";
import type { AdultIdentity } from "./identity";

/** A guarded write runs once, and once more with fresh reads when its evidence or state changed. */
export const GUARDED_WRITE_ATTEMPTS = 2;

/** An attempt whose guarded batch wrote nothing because what it read changed. */
export const EVIDENCE_CHANGED = Symbol("evidence changed");

export type GuardedRetryOutcome<T> =
  | { readonly done: true; readonly value: T }
  | { readonly done: false; readonly kind: "unauthenticated" | "evidence_changed" };

/**
 * Run `attempt` for `first`, and when its guarded batch reports changed
 * evidence, authenticate again and run it on fresh reads, up to `attempts`
 * runs in all.
 */
export async function retryGuardedWrite<T>(
  first: AdultIdentity,
  reauthenticate: () => Promise<AdultIdentity | undefined>,
  attempt: (identity: AdultIdentity) => Promise<T | typeof EVIDENCE_CHANGED>,
  attempts: number = GUARDED_WRITE_ATTEMPTS,
): Promise<GuardedRetryOutcome<T>> {
  let identity: AdultIdentity | undefined = first;
  for (let round = 0; round < attempts; round += 1) {
    if (round > 0) identity = await reauthenticate();
    if (identity === undefined) return { done: false, kind: "unauthenticated" };
    const outcome = await attempt(identity);
    if (outcome !== EVIDENCE_CHANGED) return { done: true, value: outcome };
  }
  return { done: false, kind: "evidence_changed" };
}

/**
 * Run one guarded batch. `EVIDENCE_CHANGED` when its guard failed, or when
 * `alsoChanged` says the failure is a state race that a fresh read resolves;
 * in both cases the batch wrote nothing.
 */
export async function guardedOrChanged(
  write: () => Promise<unknown>,
  alsoChanged: (error: unknown) => boolean = () => false,
): Promise<typeof EVIDENCE_CHANGED | undefined> {
  try {
    await write();
    return undefined;
  } catch (error) {
    if (error instanceof EvidenceChangedError || alsoChanged(error)) return EVIDENCE_CHANGED;
    throw error;
  }
}
