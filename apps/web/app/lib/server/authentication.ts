import { and, createTableSql, defineTable, dropTableSql, eq, gt, lte, ne, text } from "@lesto/db";
import type { BatchQuery, Db } from "@lesto/db";
import type { MigrationEntry } from "@lesto/migrate";
import { appleSignInInputSchema } from "@snackday/domain";
import { z } from "zod";

import type {
  AuthenticationOperations,
  AuthenticationOptions,
  VerifiedProviderIdentity,
} from "./application-contracts";
import { abortUnless, isBatchGuardAbort } from "./authorization";
import type { SqlGuard } from "./authorization";
import { isUniqueViolationOn } from "./unique-violation";
import {
  type AdultIdentity,
  accounts,
  authenticatedAdult,
  clearedSessionCookie,
  people,
  sessionTokenFromCookieHeader,
  VERIFIED_SESSION_COOKIE,
  VERIFIED_SESSION_TTL_MS,
  verifiedSessionCookie,
  developmentSessionCookie,
  DEV_SESSION_COOKIE,
  DEV_SESSION_TTL_MS,
} from "./identity";

const CHALLENGE_TTL_MS = 10 * 60 * 1_000;
const CONSENT_VERSION = "adult-v1";
const APPLE_PROVIDER = "apple";
const PENDING = "pending";
const ACTIVE = "active";
const verifiedEmailSchema = z.email().trim().toLowerCase();

export const authenticationChallenges = defineTable("authentication_challenges", {
  id: text("id").primaryKey(),
  provider: text("provider").notNull(),
  nonceHash: text("nonce_hash").notNull(),
  status: text("status").notNull(),
  createdAt: text("created_at").notNull(),
  expiresAt: text("expires_at").notNull(),
  consumedAt: text("consumed_at"),
});

export const providerIdentityLinks = defineTable("provider_identity_links", {
  id: text("id").primaryKey(),
  provider: text("provider").notNull(),
  issuer: text("issuer").notNull(),
  subject: text("subject").notNull(),
  accountId: text("account_id")
    .notNull()
    .references(() => accounts.id),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const verifiedIdentityEmails = defineTable("verified_identity_emails", {
  id: text("id").primaryKey(),
  linkId: text("link_id")
    .notNull()
    .references(() => providerIdentityLinks.id),
  accountId: text("account_id")
    .notNull()
    .references(() => accounts.id),
  normalizedEmail: text("normalized_email").notNull(),
  status: text("status").notNull(),
  verifiedAt: text("verified_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const adultConsents = defineTable("adult_consents", {
  id: text("id").primaryKey(),
  accountId: text("account_id")
    .notNull()
    .references(() => accounts.id),
  policyVersion: text("policy_version").notNull(),
  provider: text("provider").notNull(),
  consentedAt: text("consented_at").notNull(),
});

export const createAuthenticationSchema: MigrationEntry = {
  version: "010_create_authentication",
  migration: {
    up: async (schema) => {
      await schema.execute(createTableSql(authenticationChallenges, schema.dialect));
      await schema.execute(createTableSql(providerIdentityLinks, schema.dialect));
      await schema.execute(createTableSql(verifiedIdentityEmails, schema.dialect));
      await schema.execute(createTableSql(adultConsents, schema.dialect));
      await schema.addIndex("authentication_challenges", ["provider", "status", "expires_at"]);
      await schema.addIndex("provider_identity_links", ["provider", "issuer", "subject"], {
        unique: true,
      });
      await schema.addIndex("verified_identity_emails", ["account_id", "normalized_email"], {
        unique: true,
      });
      await schema.addIndex("verified_identity_emails", ["link_id", "status"]);
      await schema.addIndex("adult_consents", ["account_id", "policy_version"], { unique: true });
    },
    down: async (schema) => {
      await schema.execute(dropTableSql(adultConsents));
      await schema.execute(dropTableSql(verifiedIdentityEmails));
      await schema.execute(dropTableSql(providerIdentityLinks));
      await schema.execute(dropTableSql(authenticationChallenges));
    },
  },
};

function randomToken(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString("base64url");
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function pendingAppleChallenge(db: Db, challengeId: string) {
  return db
    .select()
    .from(authenticationChallenges)
    .where(
      and(
        eq(authenticationChallenges.id, challengeId),
        eq(authenticationChallenges.provider, APPLE_PROVIDER),
        eq(authenticationChallenges.status, PENDING),
      ),
    )
    .get();
}

export type SignInProvider = "apple" | "email";

const FALLBACK_DISPLAY_NAMES: Record<SignInProvider, string> = {
  apple: "Apple user",
  email: "Snackday user",
};

interface LinkedAccount {
  readonly linkId: string;
  readonly accountId: string;
  readonly personId: string;
  readonly displayName: string;
}

interface IdentityPlan {
  readonly writes: readonly BatchQuery<unknown>[];
  readonly guard: SqlGuard;
  readonly projected: AdultIdentity;
}

function allOf(guards: readonly SqlGuard[]): SqlGuard {
  return {
    sql: guards.map((guard) => guard.sql).join(" AND "),
    params: guards.flatMap((guard) => guard.params),
  };
}

function linkedAccountUnchanged(linked: LinkedAccount): SqlGuard {
  return allOf([
    {
      sql: "EXISTS (SELECT 1 FROM provider_identity_links WHERE provider_identity_links.id = ? AND provider_identity_links.account_id = ?)",
      params: [linked.linkId, linked.accountId],
    },
    {
      sql: "EXISTS (SELECT 1 FROM accounts WHERE accounts.id = ? AND accounts.person_id = ? AND accounts.status = ?)",
      params: [linked.accountId, linked.personId, ACTIVE],
    },
    {
      sql: "EXISTS (SELECT 1 FROM people WHERE people.id = ? AND people.status = ? AND people.display_name = ?)",
      params: [linked.personId, ACTIVE, linked.displayName],
    },
  ]);
}

async function activeLinkedAccount(
  db: Db,
  link: { readonly id: string; readonly accountId: string },
): Promise<LinkedAccount | undefined> {
  const account = await db.select().from(accounts).where(eq(accounts.id, link.accountId)).get();
  if (account === undefined || account.status !== ACTIVE) return undefined;
  const person = await db.select().from(people).where(eq(people.id, account.personId)).get();
  if (person === undefined || person.status !== ACTIVE) return undefined;
  return {
    linkId: link.id,
    accountId: account.id,
    personId: person.id,
    displayName: person.displayName,
  };
}

function newLinkedAccount(
  db: Db,
  provider: SignInProvider,
  identity: VerifiedProviderIdentity,
  displayName: string | undefined,
  now: string,
): { readonly linked: LinkedAccount; readonly writes: readonly BatchQuery<unknown>[] } {
  const linked: LinkedAccount = {
    linkId: `provider_identity_${crypto.randomUUID()}`,
    accountId: `account_${crypto.randomUUID()}`,
    personId: `person_${crypto.randomUUID()}`,
    displayName: displayName?.trim() || FALLBACK_DISPLAY_NAMES[provider],
  };
  return {
    linked,
    writes: [
      db.insert(people).values({
        id: linked.personId,
        displayName: linked.displayName,
        status: ACTIVE,
        createdAt: now,
        updatedAt: now,
      }),
      db.insert(accounts).values({
        id: linked.accountId,
        personId: linked.personId,
        status: ACTIVE,
        createdAt: now,
        updatedAt: now,
      }),
      db.insert(providerIdentityLinks).values({
        id: linked.linkId,
        provider,
        issuer: identity.issuer,
        subject: identity.subject,
        accountId: linked.accountId,
        createdAt: now,
        updatedAt: now,
      }),
    ],
  };
}

function verifiedEmailOf(identity: VerifiedProviderIdentity): string | undefined {
  if (!identity.emailVerified || identity.email === undefined) return undefined;
  const parsed = verifiedEmailSchema.safeParse(identity.email);
  return parsed.success ? parsed.data : undefined;
}

async function verifiedEmailPlan(
  db: Db,
  linked: LinkedAccount,
  identity: VerifiedProviderIdentity,
  now: string,
): Promise<{ readonly writes: readonly BatchQuery<unknown>[]; readonly guard?: SqlGuard }> {
  const normalizedEmail = verifiedEmailOf(identity);
  if (normalizedEmail === undefined) return { writes: [] };
  const existing = await db
    .select()
    .from(verifiedIdentityEmails)
    .where(
      and(
        eq(verifiedIdentityEmails.accountId, linked.accountId),
        eq(verifiedIdentityEmails.normalizedEmail, normalizedEmail),
      ),
    )
    .get();
  const rowId = existing?.id ?? `verified_email_${crypto.randomUUID()}`;
  const retireOtherEmails = db
    .update(verifiedIdentityEmails)
    .set({ status: "inactive", updatedAt: now })
    .where(
      and(
        eq(verifiedIdentityEmails.linkId, linked.linkId),
        eq(verifiedIdentityEmails.status, ACTIVE),
        ne(verifiedIdentityEmails.normalizedEmail, normalizedEmail),
      ),
    );
  const recordEmail =
    existing === undefined
      ? db.insert(verifiedIdentityEmails).values({
          id: rowId,
          linkId: linked.linkId,
          accountId: linked.accountId,
          normalizedEmail,
          status: ACTIVE,
          verifiedAt: now,
          updatedAt: now,
        })
      : db
          .update(verifiedIdentityEmails)
          .set({ linkId: linked.linkId, status: ACTIVE, verifiedAt: now, updatedAt: now })
          .where(eq(verifiedIdentityEmails.id, rowId));
  return {
    writes: [retireOtherEmails, recordEmail],
    guard: {
      sql: "EXISTS (SELECT 1 FROM verified_identity_emails WHERE verified_identity_emails.id = ? AND verified_identity_emails.link_id = ? AND verified_identity_emails.account_id = ? AND verified_identity_emails.normalized_email = ? AND verified_identity_emails.status = ?)",
      params: [rowId, linked.linkId, linked.accountId, normalizedEmail, ACTIVE],
    },
  };
}

async function consentWrites(
  db: Db,
  accountId: string,
  provider: SignInProvider,
  now: string,
): Promise<readonly BatchQuery<unknown>[]> {
  const existingConsent = await db
    .select()
    .from(adultConsents)
    .where(
      and(eq(adultConsents.accountId, accountId), eq(adultConsents.policyVersion, CONSENT_VERSION)),
    )
    .get();
  if (existingConsent !== undefined) return [];
  return [
    db.insert(adultConsents).values({
      id: `adult_consent_${crypto.randomUUID()}`,
      accountId,
      policyVersion: CONSENT_VERSION,
      provider,
      consentedAt: now,
    }),
  ];
}

/**
 * Read the provider link, account, person, verified email and consent, and
 * compute every row a sign-in writes. Undefined when the subject is linked to
 * an account or person that is no longer active.
 */
async function planProviderIdentity(
  db: Db,
  provider: SignInProvider,
  identity: VerifiedProviderIdentity,
  displayName: string | undefined,
  now: string,
): Promise<IdentityPlan | undefined> {
  const link = await db
    .select()
    .from(providerIdentityLinks)
    .where(
      and(
        eq(providerIdentityLinks.provider, provider),
        eq(providerIdentityLinks.issuer, identity.issuer),
        eq(providerIdentityLinks.subject, identity.subject),
      ),
    )
    .get();
  const created =
    link === undefined
      ? newLinkedAccount(db, provider, identity, displayName, now)
      : { linked: await activeLinkedAccount(db, link), writes: [] };
  const { linked } = created;
  if (linked === undefined) return undefined;
  const email = await verifiedEmailPlan(db, linked, identity, now);
  const consent = await consentWrites(db, linked.accountId, provider, now);
  return {
    writes: [...created.writes, ...email.writes, ...consent],
    guard: allOf([
      linkedAccountUnchanged(linked),
      ...(email.guard === undefined ? [] : [email.guard]),
    ]),
    projected: {
      account: { id: linked.accountId },
      person: { id: linked.personId, displayName: linked.displayName },
    },
  };
}

const IDENTITY_TABLES = [
  "people",
  "accounts",
  "provider_identity_links",
  "verified_identity_emails",
  "adult_consents",
] as const;

const STATE_CHANGED = Symbol("sign-in state changed");
const SIGN_IN_ATTEMPTS = 2;

/** A single-use sign-in proof (an Apple challenge or an email link), read at `now`. */
export interface SignInClaim {
  readonly now: string;
  readonly live: SqlGuard;
  readonly consume: BatchQuery<{ readonly changes: number }>;
  readonly provider: SignInProvider;
  readonly identity: VerifiedProviderIdentity;
  readonly displayName: string | undefined;
}

/**
 * One batch: the claim is still live, the claim is consumed, the identity
 * rows are written, and the identity rows hold what the plan read and wrote.
 * The claim stays consumed when its account is no longer active.
 */
async function writeSignInClaim(
  db: Db,
  claim: SignInClaim,
): Promise<AdultIdentity | undefined | typeof STATE_CHANGED> {
  const plan = await planProviderIdentity(
    db,
    claim.provider,
    claim.identity,
    claim.displayName,
    claim.now,
  );
  try {
    const [, consumed] = await db.batch([
      abortUnless(claim.live),
      claim.consume,
      ...(plan?.writes ?? []),
      ...(plan === undefined ? [] : [abortUnless(plan.guard)]),
    ]);
    const wonClaim = consumed.changes === 1;
    return wonClaim ? plan?.projected : undefined;
  } catch (error) {
    if (isBatchGuardAbort(error) || isUniqueViolationOn(error, IDENTITY_TABLES)) {
      return STATE_CHANGED;
    }
    throw error;
  }
}

/**
 * Redeem a single-use claim into an adult identity, reading the claim again
 * for each attempt. A claim used, expired or raced by another sign-in before
 * the batch ran writes nothing and is tried once more with fresh reads.
 */
export async function redeemSignInClaim(
  db: Db,
  readClaim: () => Promise<SignInClaim | undefined>,
): Promise<AdultIdentity | undefined> {
  for (let attempt = 0; attempt < SIGN_IN_ATTEMPTS; attempt += 1) {
    const claim = await readClaim();
    if (claim === undefined) return undefined;
    const outcome = await writeSignInClaim(db, claim);
    if (outcome !== STATE_CHANGED) return outcome;
  }
  return undefined;
}

/** Create a session for a resolved account and return its Set-Cookie value. */
export async function startSession(
  options: Pick<AuthenticationOptions, "sessions" | "secureCookies">,
  accountId: string,
): Promise<string> {
  const ttl = options.secureCookies ? VERIFIED_SESSION_TTL_MS : DEV_SESSION_TTL_MS;
  const session = await options.sessions.create(accountId, ttl);
  return options.secureCookies
    ? verifiedSessionCookie(session.token)
    : developmentSessionCookie(session.token);
}

export function createAuthentication(options: AuthenticationOptions): AuthenticationOperations {
  return {
    async challenge() {
      const nonce = randomToken();
      const challengeId = `auth_challenge_${crypto.randomUUID()}`;
      const now = options.clock();
      const nowIso = new Date(now).toISOString();
      const nonceHash = await sha256(nonce);
      await options.db.batch([
        options.db
          .delete(authenticationChallenges)
          .where(
            and(
              eq(authenticationChallenges.provider, "apple"),
              lte(authenticationChallenges.expiresAt, nowIso),
            ),
          ),
        options.db.insert(authenticationChallenges).values({
          id: challengeId,
          provider: "apple",
          nonceHash,
          status: "pending",
          createdAt: nowIso,
          expiresAt: new Date(now + CHALLENGE_TTL_MS).toISOString(),
          consumedAt: null,
        }),
      ]);
      return { challengeId, nonce };
    },

    async signIn(rawInput) {
      const input = appleSignInInputSchema.parse(rawInput);
      if (options.appleVerifier === undefined) return undefined;
      const challenge = await pendingAppleChallenge(options.db, input.challengeId);
      if (challenge === undefined || Date.parse(challenge.expiresAt) <= options.clock())
        return undefined;

      const verified = await options.appleVerifier.verify(input.identityToken, challenge.nonceHash);
      if (verified === undefined) return undefined;
      const { db } = options;
      const identity = await redeemSignInClaim(db, async () => {
        const live = await pendingAppleChallenge(db, input.challengeId);
        const clockNow = options.clock();
        if (live === undefined || Date.parse(live.expiresAt) <= clockNow) return undefined;
        const now = new Date(clockNow).toISOString();
        return {
          now,
          live: {
            sql: "EXISTS (SELECT 1 FROM authentication_challenges WHERE authentication_challenges.id = ? AND authentication_challenges.provider = ? AND authentication_challenges.status = ? AND authentication_challenges.expires_at > ?)",
            params: [live.id, APPLE_PROVIDER, PENDING, now],
          },
          consume: db
            .update(authenticationChallenges)
            .set({ status: "consumed", consumedAt: now })
            .where(
              and(
                eq(authenticationChallenges.id, live.id),
                eq(authenticationChallenges.status, PENDING),
                gt(authenticationChallenges.expiresAt, now),
              ),
            ),
          provider: APPLE_PROVIDER,
          identity: verified,
          displayName: input.displayName,
        };
      });
      if (identity === undefined) return undefined;
      return { identity, cookie: await startSession(options, identity.account.id) };
    },

    current(cookieHeader) {
      const token = sessionTokenFromCookieHeader(cookieHeader, options.secureCookies);
      if (token === undefined) return Promise.resolve(undefined);
      const name = options.secureCookies ? VERIFIED_SESSION_COOKIE : DEV_SESSION_COOKIE;
      return authenticatedAdult(options.db, options.sessions, `${name}=${token}`);
    },

    async logout(cookieHeader) {
      const token = sessionTokenFromCookieHeader(cookieHeader, options.secureCookies);
      if (token !== undefined) await options.sessions.revoke(token);
      return clearedSessionCookie(options.secureCookies);
    },
  };
}

export async function verifiedRecipientEmails(
  db: Db,
  personId: string,
): Promise<readonly string[]> {
  const person = await db.select().from(people).where(eq(people.id, personId)).get();
  if (person === undefined || person.status !== "active") return [];
  const account = await db.select().from(accounts).where(eq(accounts.personId, personId)).get();
  if (account === undefined || account.status !== "active") return [];
  const emails = await db
    .select()
    .from(verifiedIdentityEmails)
    .where(
      and(
        eq(verifiedIdentityEmails.accountId, account.id),
        eq(verifiedIdentityEmails.status, "active"),
      ),
    )
    .all();
  return [...new Set(emails.map((row) => row.normalizedEmail))].toSorted();
}
