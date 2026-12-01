import {
  and,
  createTableSql,
  defineTable,
  dropTableSql,
  eq,
  gt,
  isNull,
  lte,
  text,
} from "@lesto/db";
import type { Db } from "@lesto/db";
import type { MigrationEntry } from "@lesto/migrate";
import type { Lesto } from "@lesto/web";
import {
  adultIdentitySchema,
  emailSignInStartedSchema,
  emailSignInPreviewInputSchema,
  emailSignInPreviewSchema,
  emailSignInStartInputSchema,
  emailSignInVerifyInputSchema,
} from "@snackday/domain";
import type { AuthenticatedIdentity } from "@snackday/domain";
import type { z } from "zod";

import type { Clock, SessionService } from "./application-contracts";
import { redeemSignInClaim, startSession } from "./authentication";
import { abortUnless, isBatchGuardAbort } from "./authorization";
import type { SqlGuard } from "./authorization";
import { generateBearerToken, hashBearerToken } from "./bearer-tokens";
import type { EmailTransport } from "./email";

export const EMAIL_SIGN_IN_ISSUER = "snackday-email-link";
export const EMAIL_SIGN_IN_TTL_MS = 15 * 60 * 1_000;
/** Links one address may request inside one TTL window before requests go quiet. */
export const EMAIL_SIGN_IN_LIMIT_PER_WINDOW = 5;
const EMAIL_SIGN_IN_TTL_MINUTES = EMAIL_SIGN_IN_TTL_MS / (60 * 1_000);
const PENDING = "pending";
const CONSUMED = "consumed";

function emailSignInLinkColumnsV017() {
  return {
    id: text("id").primaryKey(),
    tokenHash: text("token_hash").notNull().unique(),
    normalizedEmail: text("normalized_email").notNull(),
    status: text("status").notNull(),
    createdAt: text("created_at").notNull(),
    expiresAt: text("expires_at").notNull(),
    sentAt: text("sent_at"),
    consumedAt: text("consumed_at"),
  };
}

const emailSignInLinksV017 = defineTable("email_sign_in_links", emailSignInLinkColumnsV017());

export const emailSignInLinks = defineTable("email_sign_in_links", {
  ...emailSignInLinkColumnsV017(),
  consumedBy: text("consumed_by"),
});

/** Each redeem attempt writes its own id into the claim it consumes, so a batch can tell it won. */
export const addSignInClaimMarkers: MigrationEntry = {
  version: "023_add_sign_in_claim_markers",
  migration: {
    up: async (schema) => {
      await schema.execute("ALTER TABLE authentication_challenges ADD COLUMN consumed_by TEXT");
      await schema.execute("ALTER TABLE email_sign_in_links ADD COLUMN consumed_by TEXT");
    },
    down: async (schema) => {
      await schema.execute("ALTER TABLE email_sign_in_links DROP COLUMN consumed_by");
      await schema.execute("ALTER TABLE authentication_challenges DROP COLUMN consumed_by");
    },
  },
};

export const createEmailSignInSchema: MigrationEntry = {
  version: "017_create_email_sign_in_links",
  migration: {
    up: async (schema) => {
      await schema.execute(createTableSql(emailSignInLinksV017, schema.dialect));
      await schema.addIndex("email_sign_in_links", ["normalized_email", "created_at"]);
      await schema.addIndex("email_sign_in_links", ["expires_at"]);
    },
    down: async (schema) => {
      await schema.execute(dropTableSql(emailSignInLinks));
    },
  },
};

export interface EmailSignInDelivery {
  readonly transport: EmailTransport;
  /** The HTTPS origin the `/sign-in#<token>` link is resolved against. */
  readonly publicBaseUrl: URL;
}

export interface EmailSignInOptions {
  readonly db: Db;
  readonly sessions: SessionService;
  readonly clock: Clock;
  readonly secureCookies: boolean;
  readonly delivery?: EmailSignInDelivery;
}

export type EmailSignInStartOutcome = "sent" | "unavailable";

export interface EmailSignInOperations {
  start(input: z.infer<typeof emailSignInStartInputSchema>): Promise<EmailSignInStartOutcome>;
  /**
   * Names the account a live link signs in to, without using the link up. The
   * full address is safe to show: only a holder of the mailed token sees it.
   */
  preview(
    input: z.infer<typeof emailSignInPreviewInputSchema>,
  ): Promise<z.infer<typeof emailSignInPreviewSchema> | undefined>;
  verify(
    input: z.infer<typeof emailSignInVerifyInputSchema>,
  ): Promise<{ readonly identity: AuthenticatedIdentity; readonly cookie: string } | undefined>;
}

/** The token rides in the fragment, which no browser sends to a server or a log. */
export function emailSignInPath(token: string): string {
  return `/sign-in#${token}`;
}

export function emailSignInText(link: string): string {
  return [
    "Use this link to sign in to Snackday:",
    link,
    "",
    `The link works once, for ${EMAIL_SIGN_IN_TTL_MINUTES} minutes.`,
    "If you did not ask to sign in, you can ignore this email.",
  ].join("\n");
}

async function liveLink(db: Db, token: string, nowIso: string) {
  const tokenHash = await hashBearerToken(token);
  return db
    .select()
    .from(emailSignInLinks)
    .where(
      and(
        eq(emailSignInLinks.tokenHash, tokenHash),
        eq(emailSignInLinks.status, "pending"),
        gt(emailSignInLinks.expiresAt, nowIso),
      ),
    )
    .get();
}

const ISSUE_ATTEMPTS = 2;

interface LinkRequest {
  readonly id: string;
  readonly tokenHash: string;
  readonly normalizedEmail: string;
  readonly now: number;
}

function liveLinksAtMostLimit(normalizedEmail: string, nowIso: string): SqlGuard {
  return {
    sql: "(SELECT COUNT(*) FROM email_sign_in_links WHERE email_sign_in_links.normalized_email = ? AND email_sign_in_links.expires_at > ?) <= ?",
    params: [normalizedEmail, nowIso, EMAIL_SIGN_IN_LIMIT_PER_WINDOW],
  };
}

/**
 * Prune expired links and store a new one in one batch, unless the address
 * already holds the per-window limit of live links. The batch ends with the
 * limit checked again, so a link another request stored after the read rolls
 * this one back.
 */
async function issueLink(
  db: Db,
  request: LinkRequest,
): Promise<"issued" | "throttled" | "changed"> {
  const nowIso = new Date(request.now).toISOString();
  const pruneExpired = db.delete(emailSignInLinks).where(lte(emailSignInLinks.expiresAt, nowIso));
  const recent = await db
    .select()
    .from(emailSignInLinks)
    .where(
      and(
        eq(emailSignInLinks.normalizedEmail, request.normalizedEmail),
        gt(emailSignInLinks.expiresAt, nowIso),
      ),
    )
    .all();
  if (recent.length >= EMAIL_SIGN_IN_LIMIT_PER_WINDOW) {
    await pruneExpired.run();
    return "throttled";
  }
  try {
    await db.batch([
      pruneExpired,
      db.insert(emailSignInLinks).values({
        id: request.id,
        tokenHash: request.tokenHash,
        normalizedEmail: request.normalizedEmail,
        status: PENDING,
        createdAt: nowIso,
        expiresAt: new Date(request.now + EMAIL_SIGN_IN_TTL_MS).toISOString(),
        sentAt: null,
        consumedAt: null,
      }),
      abortUnless(liveLinksAtMostLimit(request.normalizedEmail, nowIso)),
    ]);
  } catch (error) {
    if (isBatchGuardAbort(error)) return "changed";
    throw error;
  }
  return "issued";
}

export function createEmailSignIn(options: EmailSignInOptions): EmailSignInOperations {
  return {
    async preview(input) {
      const link = await liveLink(options.db, input.token, new Date(options.clock()).toISOString());
      return link === undefined ? undefined : { email: link.normalizedEmail };
    },

    async start(input) {
      const delivery = options.delivery;
      if (delivery === undefined) return "unavailable";

      const token = generateBearerToken();
      const tokenHash = await hashBearerToken(token);
      const id = `email_sign_in_${crypto.randomUUID()}`;
      let issued = false;
      for (let attempt = 0; attempt < ISSUE_ATTEMPTS && !issued; attempt += 1) {
        const outcome = await issueLink(options.db, {
          id,
          tokenHash,
          normalizedEmail: input.email,
          now: options.clock(),
        });
        if (outcome === "throttled") break;
        issued = outcome === "issued";
      }
      // A throttled request answers like a sent one, so the response never
      // tells a caller how often an address has asked.
      if (!issued) return "sent";

      const link = new URL(emailSignInPath(token), delivery.publicBaseUrl).toString();
      try {
        await delivery.transport.send({
          to: input.email,
          subject: "Your Snackday sign-in link",
          text: emailSignInText(link),
          idempotencyKey: `sign-in:${id}`,
        });
      } catch {
        return "unavailable";
      }
      await options.db
        .update(emailSignInLinks)
        .set({ sentAt: new Date(options.clock()).toISOString() })
        .where(eq(emailSignInLinks.id, id))
        .run();
      return "sent";
    },

    async verify(input) {
      const { db } = options;
      const identity = await redeemSignInClaim(db, async (attemptId) => {
        const nowIso = new Date(options.clock()).toISOString();
        const link = await liveLink(db, input.token, nowIso);
        if (link === undefined) return undefined;
        return {
          now: nowIso,
          consume: db
            .update(emailSignInLinks)
            .set({ status: CONSUMED, consumedAt: nowIso, consumedBy: attemptId })
            .where(
              and(
                eq(emailSignInLinks.id, link.id),
                eq(emailSignInLinks.status, PENDING),
                isNull(emailSignInLinks.consumedAt),
                gt(emailSignInLinks.expiresAt, nowIso),
              ),
            ),
          consumedBy: {
            sql: "EXISTS (SELECT 1 FROM email_sign_in_links WHERE email_sign_in_links.id = ? AND email_sign_in_links.status = ? AND email_sign_in_links.consumed_by = ?)",
            params: [link.id, CONSUMED, attemptId],
          },
          provider: "email",
          identity: {
            issuer: EMAIL_SIGN_IN_ISSUER,
            subject: link.normalizedEmail,
            email: link.normalizedEmail,
            emailVerified: true,
          },
          displayName: input.displayName,
        };
      });
      if (identity === undefined) return undefined;
      return { identity, cookie: await startSession(options, identity.account.id) };
    },
  };
}

const emailSignInUnavailable = { error: "email sign-in unavailable" } as const;
const authenticationFailed = { error: "authentication failed" } as const;

export function registerEmailSignInRoutes(app: Lesto, operations: EmailSignInOperations) {
  return app
    .post("/api/auth/email/start", async (c) => {
      const outcome = await operations.start(c.valid(emailSignInStartInputSchema));
      return outcome === "sent"
        ? c.json(emailSignInStartedSchema.parse({ sent: true }), 202)
        : c.json(emailSignInUnavailable, 503);
    })
    .post("/api/auth/email/preview", async (c) => {
      const preview = await operations.preview(c.valid(emailSignInPreviewInputSchema));
      return preview === undefined
        ? c.json(authenticationFailed, 401)
        : c.json(emailSignInPreviewSchema.parse(preview));
    })
    .post("/api/auth/email/verify", async (c) => {
      const signedIn = await operations.verify(c.valid(emailSignInVerifyInputSchema));
      if (signedIn === undefined) return c.json(authenticationFailed, 401);
      return {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Set-Cookie": signedIn.cookie,
        },
        body: JSON.stringify(adultIdentitySchema.parse(signedIn.identity)),
      };
    });
}
