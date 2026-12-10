/** A base64 32-byte key used only by tests and the local Worker proof. */
export const TEST_INVITATION_KEY = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=";

/** The Worker vars and secret every local run uses; never deployed. */
export const TEST_VARS = {
  SNACKDAY_RUNTIME_MODE: "production",
  SNACKDAY_PUBLIC_BASE_URL: "https://snackday.app/",
  SNACKDAY_EMAIL_FROM: "team@mail.snackday.test",
  SNACKDAY_COACH_REQUEST_TO: "coach@snackday.test",
  SNACKDAY_UPSTREAM_CREDENTIAL_PATH_LOGGING_SAFE: "false",
  SNACKDAY_LESSONS: "true",
  SNACKDAY_INVITATION_OUTBOX_KEY: TEST_INVITATION_KEY,
} as const;

/** The seeded Falcons co-coach whose role the guard proof takes away mid-request. */
export const GUARD_PROOF_MEMBERSHIP_ID = "adult_membership_seed_falcons_co_coach";
