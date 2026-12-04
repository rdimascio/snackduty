/** Captured from main 4e59f44 as literals, so no policy builder can hide a change. */
export const MAIN_SNACKDAY_POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' https://media.dimasciobaseball.com; font-src 'self'; connect-src 'self'; media-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

export const MAIN_COACH_POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; media-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

export const MAIN_BALLPLAYER_POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; media-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

export const MAIN_FALLBACK_POLICY = MAIN_SNACKDAY_POLICY;

/** The three seeded production hosts and the policy main served each one. */
export const MAIN_SEEDED_HOST_POLICIES: readonly (readonly [host: string, policy: string])[] = [
  ["snackday.app", MAIN_SNACKDAY_POLICY],
  ["dimasciobaseball.com", MAIN_COACH_POLICY],
  ["ballplayer.co", MAIN_BALLPLAYER_POLICY],
];
