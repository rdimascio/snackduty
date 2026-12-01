import { eq } from "@lesto/db";
import type { Db, SqlDatabase } from "@lesto/db";
import { Migrator } from "@lesto/migrate";
import { openSqlite } from "@lesto/runtime";
import { lesto } from "@lesto/web";
import { createApp } from "@lesto/kernel";
import { afterEach, describe, expect, it } from "vitest";

import type { VerifiedProviderIdentity } from "../app/lib/server/application-contracts";
import { createAuthentication } from "../app/lib/server/authentication";
import { generateBearerToken, hashBearerToken } from "../app/lib/server/bearer-tokens";
import { applicationMigrations } from "../app/lib/server/composition";
import { recordingEmailTransport } from "../app/lib/server/email";
import {
  createEmailSignIn,
  EMAIL_SIGN_IN_LIMIT_PER_WINDOW,
  EMAIL_SIGN_IN_TTL_MS,
  emailSignInLinks,
  registerEmailSignInRoutes,
} from "../app/lib/server/email-sign-in";
import {
  DEV_PERSONAS,
  ensureDevelopmentPersona,
  identityServices,
} from "../app/lib/server/identity";
import { registerSessionRoutes } from "../app/lib/server/session-routes";
import { isUniqueViolationOf } from "../app/lib/server/unique-violation";

const START = Date.parse("2026-11-30T12:00:00.000Z");
const START_ISO = new Date(START).toISOString();
const EMAIL = "racer@example.test";
const APPLE_IDENTITY: VerifiedProviderIdentity = {
  issuer: "https://appleid.apple.com",
  subject: "apple-subject-race",
  email: "racer@example.test",
  emailVerified: true,
};

const closers: (() => void)[] = [];

afterEach(() => {
  for (const close of closers.splice(0)) close();
});

/** `db` with one hook that runs once, right before the next batch, after every read of that attempt. */
function beforeNextBatch(db: Db, hook: () => Promise<void>): Db {
  let pending: (() => Promise<void>) | undefined = hook;
  return new Proxy(db, {
    get(target, property, receiver) {
      if (property !== "batch") return Reflect.get(target, property, receiver) as unknown;
      return async (queries: Parameters<Db["batch"]>[0]) => {
        const run = pending;
        pending = undefined;
        if (run !== undefined) await run();
        return target.batch(queries);
      };
    },
  });
}

async function fixture() {
  const opened = await openSqlite(":memory:");
  closers.push(opened.close);
  const sql = opened.db;
  await new Migrator(sql, applicationMigrations, { dialect: "sqlite" }).migrate();
  const services = await identityServices(sql, { mode: "verified", clock: () => START });
  return { sql, db: services.db, sessions: services.sessions };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function emailSignIn(setup: Fixture, db: Db = setup.db) {
  return createEmailSignIn({
    db,
    sessions: setup.sessions,
    clock: () => START,
    secureCookies: true,
    delivery: {
      transport: recordingEmailTransport(),
      publicBaseUrl: new URL("https://staging.snackduty.test"),
    },
  });
}

/** `db` whose `nth` select waits for `hook` before it reads, so a write can land between two reads. */
function beforeSelect(db: Db, nth: number, hook: () => Promise<void>): Db {
  let selects = 0;
  const deferred = <T extends object>(builder: T): T =>
    new Proxy(builder, {
      get(target, property) {
        const value = Reflect.get(target, property, target) as unknown;
        if (typeof value !== "function") return value;
        const method = value as (...args: unknown[]) => unknown;
        if (property === "get" || property === "all") {
          return async (...args: unknown[]) => {
            await hook();
            return method.apply(target, args);
          };
        }
        return (...args: unknown[]) => deferred(method.apply(target, args) as object);
      },
    });
  return new Proxy(db, {
    get(target, property, receiver) {
      if (property !== "select") return Reflect.get(target, property, receiver) as unknown;
      return (...args: Parameters<Db["select"]>) => {
        selects += 1;
        const builder = target.select(...args);
        return selects === nth ? deferred(builder) : builder;
      };
    },
  });
}

function appleSignIn(
  setup: Fixture,
  db: Db = setup.db,
  identity: VerifiedProviderIdentity = APPLE_IDENTITY,
) {
  return createAuthentication({
    db,
    sessions: setup.sessions,
    clock: () => START,
    secureCookies: true,
    appleVerifier: { verify: () => Promise.resolve(identity) },
  });
}

async function storedLink(setup: Fixture): Promise<string> {
  const token = generateBearerToken();
  await setup.db
    .insert(emailSignInLinks)
    .values({
      id: `email_sign_in_${crypto.randomUUID()}`,
      tokenHash: await hashBearerToken(token),
      normalizedEmail: EMAIL,
      status: "pending",
      createdAt: START_ISO,
      expiresAt: new Date(START + EMAIL_SIGN_IN_TTL_MS).toISOString(),
      sentAt: null,
      consumedAt: null,
    })
    .run();
  return token;
}

async function rowCount(sql: SqlDatabase, table: string): Promise<number> {
  const row = (await sql.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()) as { n: number };
  return row.n;
}

async function identityRowCounts(sql: SqlDatabase) {
  return {
    people: await rowCount(sql, "people"),
    accounts: await rowCount(sql, "accounts"),
    links: await rowCount(sql, "provider_identity_links"),
    emails: await rowCount(sql, "verified_identity_emails"),
    consents: await rowCount(sql, "adult_consents"),
    sessions: await rowCount(sql, "lesto_sessions"),
  };
}

const NO_IDENTITY_ROWS = {
  people: 0,
  accounts: 0,
  links: 0,
  emails: 0,
  consents: 0,
  sessions: 0,
};

function linkState(sql: SqlDatabase) {
  return sql.prepare("SELECT status, consumed_at FROM email_sign_in_links").all();
}

/** Two redeems of one link: the second reads first, and the first runs to the end before the second's batch. */
async function redeemTwiceInterleaved(setup: Fixture, token: string) {
  let first: Awaited<ReturnType<ReturnType<typeof emailSignIn>["verify"]>>;
  const second = await emailSignIn(
    setup,
    beforeNextBatch(setup.db, async () => {
      first = await emailSignIn(setup).verify({ token, adultConsent: true });
    }),
  ).verify({ token, adultConsent: true });
  return [first, second];
}

describe("email link redeem batch", () => {
  it("lets exactly one of two concurrent redeems of one link sign in", async () => {
    const setup = await fixture();
    const operations = emailSignIn(setup);
    const firstVisit = await operations.verify({
      token: await storedLink(setup),
      adultConsent: true,
    });
    const token = await storedLink(setup);

    const outcomes = await redeemTwiceInterleaved(setup, token);

    const signedIn = outcomes.filter((outcome) => outcome !== undefined);
    expect(signedIn).toHaveLength(1);
    expect(signedIn[0]?.identity).toEqual(firstVisit?.identity);
    expect(await identityRowCounts(setup.sql)).toEqual({
      people: 1,
      accounts: 1,
      links: 1,
      emails: 1,
      consents: 1,
      sessions: 2,
    });
  });

  it("lets exactly one of two concurrent first redeems of one link create the account", async () => {
    const setup = await fixture();
    const token = await storedLink(setup);

    const outcomes = await redeemTwiceInterleaved(setup, token);

    expect(outcomes.filter((outcome) => outcome !== undefined)).toHaveLength(1);
    expect(await identityRowCounts(setup.sql)).toEqual({
      people: 1,
      accounts: 1,
      links: 1,
      emails: 1,
      consents: 1,
      sessions: 1,
    });
  });

  it("writes nothing when the link is used after the read and before the batch", async () => {
    const setup = await fixture();
    const token = await storedLink(setup);
    const usedElsewhere = beforeNextBatch(setup.db, async () => {
      await setup.db
        .update(emailSignInLinks)
        .set({ status: "consumed", consumedAt: START_ISO })
        .where(eq(emailSignInLinks.normalizedEmail, EMAIL))
        .run();
    });

    expect(
      await emailSignIn(setup, usedElsewhere).verify({ token, adultConsent: true }),
    ).toBeUndefined();
    expect(await identityRowCounts(setup.sql)).toEqual(NO_IDENTITY_ROWS);
  });

  it("writes nothing and leaves the link unused when it expires after the read", async () => {
    const setup = await fixture();
    const token = await storedLink(setup);
    const expiredMeanwhile = beforeNextBatch(setup.db, async () => {
      await setup.db
        .update(emailSignInLinks)
        .set({ expiresAt: START_ISO })
        .where(eq(emailSignInLinks.normalizedEmail, EMAIL))
        .run();
    });

    expect(
      await emailSignIn(setup, expiredMeanwhile).verify({ token, adultConsent: true }),
    ).toBeUndefined();
    expect(await identityRowCounts(setup.sql)).toEqual(NO_IDENTITY_ROWS);
    expect(await linkState(setup.sql)).toEqual([{ status: "pending", consumed_at: null }]);
  });

  it("signs nobody in when the linked account is deactivated after the read", async () => {
    const setup = await fixture();
    const operations = emailSignIn(setup);
    const firstVisit = await operations.verify({
      token: await storedLink(setup),
      adultConsent: true,
    });
    const accountId = firstVisit?.identity.account.id ?? "";
    const token = await storedLink(setup);
    const deactivated = beforeNextBatch(setup.db, async () => {
      await setup.sql
        .prepare("UPDATE accounts SET status = 'revoked' WHERE id = ?")
        .run([accountId]);
    });

    expect(
      await emailSignIn(setup, deactivated).verify({ token, adultConsent: true }),
    ).toBeUndefined();
    expect(await rowCount(setup.sql, "lesto_sessions")).toBe(1);
  });

  it("answers a replay and a redeem that lost its link with the same 401 body", async () => {
    const setup = await fixture();
    const app = await createApp({
      db: setup.sql,
      app: registerEmailSignInRoutes(lesto(), emailSignIn(setup)),
      migrations: [],
    });
    const token = await storedLink(setup);
    const verify = () =>
      app.handle("POST", "/api/auth/email/verify", {
        headers: { "sec-fetch-site": "same-origin" },
        body: { token, displayName: "Riley Racer", adultConsent: true },
      });

    const first = await verify();
    expect(first.status).toBe(200);
    expect(JSON.parse(first.body)).toMatchObject({ person: { displayName: "Riley Racer" } });
    expect(first.headers["Set-Cookie"]).toMatch(
      /^__Host-snackday_session=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000$/u,
    );
    const replay = await verify();
    expect({ status: replay.status, body: JSON.parse(replay.body) }).toEqual({
      status: 401,
      body: { error: "authentication failed" },
    });

    const lostToken = await storedLink(setup);
    const lost = await createApp({
      db: setup.sql,
      app: registerEmailSignInRoutes(
        lesto(),
        emailSignIn(
          setup,
          beforeNextBatch(setup.db, async () => {
            await setup.sql
              .prepare("UPDATE email_sign_in_links SET status = 'consumed' WHERE token_hash = ?")
              .run([await hashBearerToken(lostToken)]);
          }),
        ),
      ),
      migrations: [],
    });
    const lostResponse = await lost.handle("POST", "/api/auth/email/verify", {
      headers: { "sec-fetch-site": "same-origin" },
      body: { token: lostToken, adultConsent: true },
    });
    expect({ status: lostResponse.status, body: lostResponse.body }).toEqual({
      status: replay.status,
      body: replay.body,
    });
  });
});

describe("email link issue batch", () => {
  it("stores no link past the limit when another request filled the window after the read", async () => {
    const setup = await fixture();
    for (let stored = 1; stored < EMAIL_SIGN_IN_LIMIT_PER_WINDOW; stored += 1) {
      await storedLink(setup);
    }
    const transport = recordingEmailTransport();
    const filledMeanwhile = beforeNextBatch(setup.db, async () => {
      await storedLink(setup);
    });
    const operations = createEmailSignIn({
      db: filledMeanwhile,
      sessions: setup.sessions,
      clock: () => START,
      secureCookies: true,
      delivery: { transport, publicBaseUrl: new URL("https://staging.snackduty.test") },
    });

    expect(await operations.start({ email: EMAIL })).toBe("sent");
    expect(transport.messages).toHaveLength(0);
    expect(await rowCount(setup.sql, "email_sign_in_links")).toBe(EMAIL_SIGN_IN_LIMIT_PER_WINDOW);
  });
});

describe("Apple sign-in batch", () => {
  it("creates one account and person when another first sign-in for the subject lands first", async () => {
    const setup = await fixture();
    const [winnerChallenge, racedChallenge] = [
      await appleSignIn(setup).challenge(),
      await appleSignIn(setup).challenge(),
    ];
    let winner: Awaited<ReturnType<ReturnType<typeof appleSignIn>["signIn"]>>;
    const raced = beforeNextBatch(setup.db, async () => {
      winner = await appleSignIn(setup).signIn({
        challengeId: winnerChallenge.challengeId,
        identityToken: "provider-token-a",
        displayName: "First Name",
        adultConsent: true,
      });
    });

    const loser = await appleSignIn(setup, raced).signIn({
      challengeId: racedChallenge.challengeId,
      identityToken: "provider-token-b",
      displayName: "Second Name",
      adultConsent: true,
    });

    expect(winner).toBeDefined();
    expect(loser?.identity).toEqual(winner?.identity);
    expect(loser?.identity.person.displayName).toBe("First Name");
    expect(await identityRowCounts(setup.sql)).toEqual({
      people: 1,
      accounts: 1,
      links: 1,
      emails: 1,
      consents: 1,
      sessions: 2,
    });
  });

  it("writes nothing when the challenge is used after the read and before the batch", async () => {
    const setup = await fixture();
    const challenge = await appleSignIn(setup).challenge();
    const usedElsewhere = beforeNextBatch(setup.db, async () => {
      await setup.sql
        .prepare("UPDATE authentication_challenges SET status = 'consumed' WHERE id = ?")
        .run([challenge.challengeId]);
    });

    expect(
      await appleSignIn(setup, usedElsewhere).signIn({
        challengeId: challenge.challengeId,
        identityToken: "provider-token",
        adultConsent: true,
      }),
    ).toBeUndefined();
    expect(await identityRowCounts(setup.sql)).toEqual(NO_IDENTITY_ROWS);
  });

  it("signs in only one of two subjects racing one challenge", async () => {
    const setup = await fixture();
    const challenge = await appleSignIn(setup).challenge();
    const otherSubject = { ...APPLE_IDENTITY, subject: "apple-subject-other" };
    let winner: Awaited<ReturnType<ReturnType<typeof appleSignIn>["signIn"]>>;
    const raced = beforeNextBatch(setup.db, async () => {
      winner = await appleSignIn(setup, setup.db, otherSubject).signIn({
        challengeId: challenge.challengeId,
        identityToken: "provider-token-other",
        adultConsent: true,
      });
    });

    const loser = await appleSignIn(setup, raced).signIn({
      challengeId: challenge.challengeId,
      identityToken: "provider-token",
      adultConsent: true,
    });

    expect(winner).toBeDefined();
    expect(loser).toBeUndefined();
    expect(await identityRowCounts(setup.sql)).toEqual({
      people: 1,
      accounts: 1,
      links: 1,
      emails: 1,
      consents: 1,
      sessions: 1,
    });
  });

  it("writes nothing and leaves the challenge pending when it expires after the read", async () => {
    const setup = await fixture();
    const challenge = await appleSignIn(setup).challenge();
    const expiredMeanwhile = beforeNextBatch(setup.db, async () => {
      await setup.sql
        .prepare("UPDATE authentication_challenges SET expires_at = ? WHERE id = ?")
        .run([START_ISO, challenge.challengeId]);
    });

    expect(
      await appleSignIn(setup, expiredMeanwhile).signIn({
        challengeId: challenge.challengeId,
        identityToken: "provider-token",
        adultConsent: true,
      }),
    ).toBeUndefined();
    expect(await identityRowCounts(setup.sql)).toEqual(NO_IDENTITY_ROWS);
    expect(
      await setup.sql
        .prepare("SELECT status, consumed_at FROM authentication_challenges WHERE id = ?")
        .get([challenge.challengeId]),
    ).toEqual({ status: "pending", consumed_at: null });
  });

  it("throws a unique race that repeats on the retry instead of answering 401", async () => {
    const setup = await fixture();
    await setup.sql.exec(
      "CREATE TRIGGER refuse_links BEFORE INSERT ON provider_identity_links BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: provider_identity_links.subject'); END",
    );
    const challenge = await appleSignIn(setup).challenge();

    await expect(
      appleSignIn(setup).signIn({
        challengeId: challenge.challengeId,
        identityToken: "provider-token",
        adultConsent: true,
      }),
    ).rejects.toThrow("UNIQUE constraint failed: provider_identity_links.subject");
    expect(await identityRowCounts(setup.sql)).toEqual(NO_IDENTITY_ROWS);
  });

  it("answers a replayed challenge with the same 401 as before", async () => {
    const setup = await fixture();
    const app = await createApp({
      db: setup.sql,
      app: registerSessionRoutes(lesto(), appleSignIn(setup)),
      migrations: [],
    });
    const challenge = JSON.parse((await app.handle("POST", "/api/auth/apple/challenge")).body) as {
      challengeId: string;
    };
    const signIn = () =>
      app.handle("POST", "/api/auth/apple/sign-in", {
        body: { challengeId: challenge.challengeId, identityToken: "token", adultConsent: true },
      });

    expect((await signIn()).status).toBe(200);
    const replay = await signIn();
    expect({ status: replay.status, body: JSON.parse(replay.body) }).toEqual({
      status: 401,
      body: { error: "authentication failed" },
    });
  });
});

describe("isUniqueViolationOf on the Postgres error shape", () => {
  const postgresError = (constraint: string) =>
    Object.assign(new Error(`duplicate key value violates unique constraint "${constraint}"`), {
      code: "23505",
      constraint,
    });

  it("matches the named index exactly and no other index on the same table", () => {
    const accountsPrimaryKey = [{ table: "accounts", index: "accounts_pkey" }];

    expect(isUniqueViolationOf(postgresError("accounts_pkey"), accountsPrimaryKey)).toBe(true);
    expect(isUniqueViolationOf(postgresError("accounts_person_id_key"), accountsPrimaryKey)).toBe(
      false,
    );
  });
});

describe("development persona batch", () => {
  it("returns the fixture when another sign-in created it after the read", async () => {
    const setup = await fixture();
    const raced = beforeNextBatch(setup.db, async () => {
      await ensureDevelopmentPersona(setup.db, "default");
    });

    const identity = await ensureDevelopmentPersona(raced, "default");

    expect(identity.account.id).toBe(DEV_PERSONAS.default.accountId);
    expect(await rowCount(setup.sql, "people")).toBe(1);
    expect(await rowCount(setup.sql, "accounts")).toBe(1);
  });

  it("reads again when another sign-in creates the fixture between its two reads", async () => {
    const setup = await fixture();
    const torn = beforeSelect(setup.db, 2, async () => {
      await ensureDevelopmentPersona(setup.db, "default");
    });

    const identity = await ensureDevelopmentPersona(torn, "default");

    expect(identity.account.id).toBe(DEV_PERSONAS.default.accountId);
    expect(await rowCount(setup.sql, "people")).toBe(1);
    expect(await rowCount(setup.sql, "accounts")).toBe(1);
  });

  it("still refuses a fixture with only one of its two rows", async () => {
    const setup = await fixture();
    await setup.sql
      .prepare(
        "INSERT INTO people (id, display_name, status, created_at, updated_at) VALUES (?, ?, 'active', ?, ?)",
      )
      .run([DEV_PERSONAS.default.personId, DEV_PERSONAS.default.displayName, START_ISO, START_ISO]);

    await expect(ensureDevelopmentPersona(setup.db, "default")).rejects.toThrow(
      "Development identity is unavailable.",
    );
  });
});
