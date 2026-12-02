import type { SqlDatabase } from "@lesto/db";
import { createApp } from "@lesto/kernel";
import { openSqlite } from "@lesto/runtime";
import { ACCOUNT_ERASE_CONFIRMATION } from "@snackday/domain";
import { beforeEach, describe, expect, it } from "vitest";

import { applySeed } from "../app/dev/seed-database";
import { SEED_CHILDREN, SEED_TEAMS } from "../app/dev/seed-personas";
import { registerDevSignIn } from "../app/dev/sign-in";
import { createApplication } from "../app/lib/server/composition";
import {
  ACCOUNT_ERASE_RETRY_MESSAGE,
  accountEraseFailure,
} from "../app/account/account-erase-failure";
import { ACCOUNT_ERASE_INTERRUPTED, ERASED_ADULT_DISPLAY_NAME } from "../app/lib/server/erasure";
import { identityServices } from "../app/lib/server/identity";
import { aesGcmInvitationPayloadCipher } from "../app/lib/server/invitation-outbox";
import { devInviteDeliverer } from "../app/lib/server/invite-delivery";
import { storedChildIdentityKey } from "../app/lib/server/people-identity";
import { D1_MAX_BOUND_PARAMETERS } from "../app/skills/skill-events";
import { registerRuntimePages } from "../runtime/web-surface";
import { batchInterference } from "./support/batch-interference";

type Handle = Awaited<ReturnType<typeof createApp>>["handle"];
type Write = (sql: SqlDatabase) => Promise<void>;

const sameOrigin = { "sec-fetch-site": "same-origin" };
const GUARDED_BATCH = "batch_guard";
const { avery, blake } = SEED_CHILDREN;
const { coached, second } = SEED_TEAMS;
const confirmAccount = { confirm: ACCOUNT_ERASE_CONFIRMATION };
const participantNotFound = { error: "participant not found" };
const LARGE_ACCOUNT_ROWS = 120;
const LARGE_ACCOUNT_MAX_STATEMENTS = 45;
const ROW_LOCK = "SET status = status";

let handle: Handle;
let opened: SqlDatabase;
let between: ReturnType<typeof batchInterference>;
let statementParameters: number[];
let batchStatements: number[];
let batchSql: string[];

beforeEach(async () => {
  opened = (await openSqlite(":memory:")).db;
  between = batchInterference(opened);
  statementParameters = [];
  batchStatements = [];
  batchSql = [];
  const recorded: SqlDatabase = {
    ...between.sql,
    prepare: (text) => {
      const statement = between.sql.prepare(text);
      return {
        run: (params) => {
          statementParameters.push(params?.length ?? 0);
          return statement.run(params);
        },
        get: (params) => {
          statementParameters.push(params?.length ?? 0);
          return statement.get(params);
        },
        all: (params) => {
          statementParameters.push(params?.length ?? 0);
          return statement.all(params);
        },
      };
    },
    batch: (statements) => {
      batchStatements.push(statements.length);
      batchSql.push(...statements.map((statement) => statement.sql));
      statementParameters.push(...statements.map((statement) => statement.params.length));
      return between.sql.batch(statements);
    },
  };
  const { db, sessions } = await identityServices(recorded, { mode: "development" });
  const { config } = createApplication({
    sql: recorded,
    db,
    sessions,
    clock: Date.now,
    mode: "development",
    developmentSignIn: true,
    inviteDelivery: devInviteDeliverer(),
    invitationCipher: aesGcmInvitationPayloadCipher(new Uint8Array(32).fill(7)),
  });
  await registerRuntimePages(config.app);
  const app = registerDevSignIn(config.app, { enabled: true, db, sessions });
  handle = (await createApp({ ...config, app })).handle;
  await applySeed(opened);
});

async function cookieFor(persona: string): Promise<string> {
  const response = await handle("POST", "/api/dev/sign-in", {
    headers: sameOrigin,
    body: { persona },
  });
  expect(response.status).toBe(200);
  const cookie = response.headers["Set-Cookie"]?.split(";")[0];
  if (cookie === undefined) throw new Error(`No session cookie for ${persona}.`);
  return cookie;
}

function post(path: string, cookie: string, body: unknown) {
  return handle("POST", path, { headers: { ...sameOrigin, cookie }, body });
}

function eraseChild(cookie: string, child: { participantId: string; displayName: string }) {
  return post(`/api/participants/${child.participantId}/erase`, cookie, {
    confirmName: child.displayName,
  });
}

function eraseAccount(cookie: string) {
  return post("/api/account/erase", cookie, confirmAccount);
}

function run(statement: string, params: unknown[] = []): Write {
  return async (sql) => {
    await sql.prepare(statement).run(params);
  };
}

function stamp(): string {
  return new Date().toISOString();
}

async function databaseText(): Promise<string> {
  const tables = (await opened
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()) as { name: string }[];
  const dumps = await Promise.all(
    tables.map(async ({ name }) =>
      JSON.stringify(await opened.prepare(`SELECT * FROM "${name}"`).all()),
    ),
  );
  return dumps.join("\n");
}

async function personRow(personId: string) {
  return (await opened
    .prepare("SELECT display_name, status FROM people WHERE id = ?")
    .get([personId])) as { display_name: string; status: string } | undefined;
}

function ownerMembership(id: string, teamId: string, personId: string): Write {
  const at = stamp();
  return run(
    "INSERT INTO adult_memberships (id, team_id, person_id, role, status, created_at, updated_at) VALUES (?, ?, ?, 'owner', 'active', ?, ?)",
    [id, teamId, personId, at, at],
  );
}

function managingGuardian(id: string, personId: string, participantId: string): Write {
  const at = stamp();
  return run(
    `INSERT INTO guardian_relationships (id, guardian_person_id, participant_id, relationship, status, permissions, created_at, updated_at) VALUES (?, ?, ?, 'parent', 'active', '["participant.read","participant.manage"]', ?, ?)`,
    [id, personId, participantId, at, at],
  );
}

describe("child erasure on one guarded batch", () => {
  it("writes nothing and answers the old 404 when the guardian is revoked before the batch", async () => {
    const parent = await cookieFor("parent");
    between.beforeNextBatch(
      GUARDED_BATCH,
      run("UPDATE guardian_relationships SET status = 'revoked' WHERE id = ?", [
        "guardian_relationship_seed_parent_avery",
      ]),
    );

    const response = await eraseChild(parent, avery);

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(404);
    expect(JSON.parse(response.body)).toEqual(participantNotFound);
    expect((await databaseText()).includes(avery.displayName)).toBe(true);
  });

  it("writes nothing and answers 409 when a roster row on a second team lands before the batch", async () => {
    const parent = await cookieFor("parent");
    const key = await storedChildIdentityKey({
      displayName: avery.displayName,
      birthDate: (
        (await opened
          .prepare("SELECT birth_date FROM participants WHERE id = ?")
          .get([avery.participantId])) as { birth_date: string | null }
      ).birth_date,
    });
    const at = stamp();
    between.beforeNextBatch(
      GUARDED_BATCH,
      run(
        "INSERT INTO memberships (id, team_id, season_id, member_kind, member_participant_id, status, created_at, updated_at, child_identity_key) VALUES ('membership_erase_race', ?, ?, 'participant', ?, 'active', ?, ?, ?)",
        [second.teamId, second.seasonId, avery.participantId, at, at, key],
      ),
    );

    const response = await eraseChild(parent, avery);

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(409);
    expect(JSON.parse(response.body)).toEqual({
      error: "this child is on more than one team, so erasing needs support",
    });
    expect((await databaseText()).includes(avery.displayName)).toBe(true);
  });

  it("erases a placeholder guardian linked before the batch, leaving no orphan name", async () => {
    const parent = await cookieFor("parent");
    const at = stamp();
    between.beforeNextBatch(GUARDED_BATCH, async (sql) => {
      await run(
        "INSERT INTO people (id, display_name, status, created_at, updated_at) VALUES ('person_late_placeholder', 'Late Placeholder', 'active', ?, ?)",
        [at, at],
      )(sql);
      await run(
        `INSERT INTO guardian_relationships (id, guardian_person_id, participant_id, relationship, status, permissions, created_at, updated_at) VALUES ('guardian_relationship_late', 'person_late_placeholder', ?, 'guardian', 'active', '["participant.read"]', ?, ?)`,
        [blake.participantId, at, at],
      )(sql);
    });

    const response = await eraseChild(parent, blake);

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(200);
    expect(await personRow("person_late_placeholder")).toBeUndefined();
    const remaining = (await databaseText()).toLowerCase();
    expect(remaining.includes("late placeholder")).toBe(false);
    expect(remaining.includes("blake")).toBe(false);
    expect(remaining.includes(avery.displayName.toLowerCase())).toBe(true);
  });

  it("answers the second of two racing erases with the old 404", async () => {
    const parent = await cookieFor("parent");
    let first: { status: number } | undefined;
    between.beforeNextBatch(GUARDED_BATCH, async () => {
      first = await eraseChild(parent, avery);
    });

    const racing = await eraseChild(parent, avery);

    expect(between.firedCount()).toBe(1);
    expect(first?.status).toBe(200);
    expect(racing.status).toBe(404);
    expect(JSON.parse(racing.body)).toEqual(participantNotFound);
  });

  it("answers a repeated erase with the old 404", async () => {
    const parent = await cookieFor("parent");

    expect((await eraseChild(parent, avery)).status).toBe(200);
    const again = await eraseChild(parent, avery);

    expect(again.status).toBe(404);
    expect(JSON.parse(again.body)).toEqual(participantNotFound);
  });
});

describe("account erasure on one guarded batch", () => {
  it("writes nothing and answers 409 when the other owner's ownership ends before the batch", async () => {
    await ownerMembership(
      "adult_membership_co_owner",
      coached.teamId,
      "person_seed_co_coach",
    )(opened);
    const headCoach = await cookieFor("head-coach");
    between.beforeNextBatch(
      GUARDED_BATCH,
      run("UPDATE adult_memberships SET status = 'revoked' WHERE id = 'adult_membership_co_owner'"),
    );

    const response = await eraseAccount(headCoach);

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(409);
    expect(JSON.parse(response.body)).toEqual({
      error: "account erase blocked",
      soleOwnerTeams: [{ id: coached.teamId, name: coached.name }],
      soleGuardianOf: [],
    });
    expect(await personRow("person_seed_head_coach")).toEqual({
      display_name: "Hana Headcoach",
      status: "active",
    });
  });

  it("writes nothing and answers 409 when a team the adult created lands before the batch", async () => {
    const member = await cookieFor("team-member");
    const at = stamp();
    between.beforeNextBatch(
      GUARDED_BATCH,
      run(
        "INSERT INTO teams (id, name, status, created_by_person_id, created_at, updated_at, organization_id) VALUES ('team_late', 'Late Team', 'active', 'person_seed_team_member', ?, ?, 'org_snackday')",
        [at, at],
      ),
    );

    const response = await eraseAccount(member);

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(409);
    expect(JSON.parse(response.body)).toMatchObject({
      soleOwnerTeams: [{ id: "team_late", name: "Late Team" }],
    });
    expect(await personRow("person_seed_team_member")).toEqual({
      display_name: "Max Member",
      status: "active",
    });
  });

  it("writes nothing and answers 409 when the other managing guardian's link ends before the batch", async () => {
    await managingGuardian(
      "guardian_relationship_co_avery",
      "person_dev_second_adult",
      avery.participantId,
    )(opened);
    await managingGuardian(
      "guardian_relationship_co_blake",
      "person_dev_second_adult",
      blake.participantId,
    )(opened);
    const parent = await cookieFor("parent");
    between.beforeNextBatch(
      GUARDED_BATCH,
      run(
        "UPDATE guardian_relationships SET status = 'revoked' WHERE id = 'guardian_relationship_co_blake'",
      ),
    );

    const response = await eraseAccount(parent);

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(409);
    expect(JSON.parse(response.body)).toEqual({
      error: "account erase blocked",
      soleOwnerTeams: [],
      soleGuardianOf: [{ participantId: blake.participantId }],
    });
    expect(await personRow("person_seed_parent")).toEqual({
      display_name: "Pat Parent",
      status: "active",
    });
  });

  it("keeps an owner when two co-owners erase at once", async () => {
    await ownerMembership(
      "adult_membership_co_owner",
      coached.teamId,
      "person_seed_co_coach",
    )(opened);
    const headCoach = await cookieFor("head-coach");
    const coCoach = await cookieFor("co-coach");
    let first: { status: number } | undefined;
    between.beforeNextBatch(GUARDED_BATCH, async () => {
      first = await eraseAccount(coCoach);
    });

    const racing = await eraseAccount(headCoach);

    expect(between.firedCount()).toBe(1);
    expect(first?.status).toBe(200);
    expect(racing.status).toBe(409);
    expect(JSON.parse(racing.body)).toMatchObject({
      soleOwnerTeams: [{ id: coached.teamId, name: coached.name }],
    });
    expect(await personRow("person_seed_head_coach")).toEqual({
      display_name: "Hana Headcoach",
      status: "active",
    });
  });

  it("answers a repeated erase with the old 401", async () => {
    const member = await cookieFor("team-member");

    expect((await eraseAccount(member)).status).toBe(200);
    const again = await eraseAccount(member);

    expect(again.status).toBe(401);
    expect(JSON.parse(again.body)).toEqual({ error: "authentication required" });
  });

  it("keeps every statement of a large account's erase under D1's bound parameter limit", async () => {
    const memberId = "person_seed_team_member";
    const at = stamp();
    for (let index = 0; index < LARGE_ACCOUNT_ROWS; index += 1) {
      const teamId = `team_large_${index}`;
      await run(
        "INSERT INTO teams (id, name, status, created_by_person_id, created_at, updated_at, organization_id) VALUES (?, ?, 'active', 'person_seed_co_coach', ?, ?, 'org_snackday')",
        [teamId, `Large ${index}`, at, at],
      )(opened);
      await ownerMembership(`adult_membership_large_${index}`, teamId, memberId)(opened);
      await run(
        "INSERT INTO people (id, display_name, status, created_at, updated_at) VALUES (?, ?, 'active', ?, ?)",
        [`person_large_child_${index}`, `Large Child ${index}`, at, at],
      )(opened);
      await run(
        "INSERT INTO participants (id, person_id, birth_date, status, created_at, updated_at) VALUES (?, ?, NULL, 'active', ?, ?)",
        [`participant_large_${index}`, `person_large_child_${index}`, at, at],
      )(opened);
      await managingGuardian(
        `guardian_large_member_${index}`,
        memberId,
        `participant_large_${index}`,
      )(opened);
      await managingGuardian(
        `guardian_large_co_${index}`,
        "person_seed_co_coach",
        `participant_large_${index}`,
      )(opened);
    }
    for (let index = 0; index < LARGE_ACCOUNT_ROWS; index += 1) {
      const email = `member-${index}@snackday.test`;
      await run(
        "INSERT INTO provider_identity_links (id, provider, issuer, subject, account_id, created_at, updated_at) VALUES (?, 'email', 'test', ?, 'account_seed_team_member', ?, ?)",
        [`provider_identity_large_${index}`, email, at, at],
      )(opened);
      await run(
        "INSERT INTO verified_identity_emails (id, link_id, account_id, normalized_email, status, verified_at, updated_at) VALUES (?, ?, 'account_seed_team_member', ?, 'active', ?, ?)",
        [`verified_email_large_${index}`, `provider_identity_large_${index}`, email, at, at],
      )(opened);
    }
    const member = await cookieFor("team-member");
    statementParameters.length = 0;
    batchStatements.length = 0;

    const response = await eraseAccount(member);

    expect(response.status).toBe(200);
    expect(await personRow(memberId)).toEqual({
      display_name: ERASED_ADULT_DISPLAY_NAME,
      status: "deleted",
    });
    expect(batchStatements).toHaveLength(1);
    expect(batchStatements[0]).toBeLessThanOrEqual(LARGE_ACCOUNT_MAX_STATEMENTS);
    expect(Math.max(...statementParameters)).toBeLessThanOrEqual(D1_MAX_BOUND_PARAMETERS);
    expect(batchSql.filter((sql) => sql.includes(ROW_LOCK))).toEqual([]);
    const remaining = await databaseText();
    expect(remaining.includes("member-0@snackday.test")).toBe(false);
    expect(remaining.includes(`member-${LARGE_ACCOUNT_ROWS - 1}@snackday.test`)).toBe(false);
  });
});

const BLAKE_PERSON_ID = "person_seed_child_blake";
const MEMBER_ACCOUNT_ID = "account_seed_team_member";

/** Runs `write`, then arms `next` for the batch after this one. */
function thenBeforeNextBatch(write: Write, next: Write): Write {
  return async (sql) => {
    await write(sql);
    between.beforeNextBatch(GUARDED_BATCH, next);
  };
}

/** An adult membership row that still names the child's person, so deleting that person fails a foreign key. */
function membershipNamingBlake(): Write {
  const at = stamp();
  return run(
    "INSERT INTO memberships (id, team_id, season_id, member_kind, member_person_id, status, created_at, updated_at) VALUES ('membership_names_blake', ?, ?, 'adult', ?, 'active', ?, ?)",
    [coached.teamId, coached.seasonId, BLAKE_PERSON_ID, at, at],
  );
}

const removeMembershipNamingBlake = run(
  "DELETE FROM memberships WHERE id = 'membership_names_blake'",
);

function verifiedEmail(index: number): Write {
  const at = stamp();
  const email = `late-${index}@snackday.test`;
  return async (sql) => {
    await run(
      "INSERT INTO provider_identity_links (id, provider, issuer, subject, account_id, created_at, updated_at) VALUES (?, 'email', 'test', ?, ?, ?, ?)",
      [`provider_identity_late_${index}`, email, MEMBER_ACCOUNT_ID, at, at],
    )(sql);
    await run(
      "INSERT INTO verified_identity_emails (id, link_id, account_id, normalized_email, status, verified_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?)",
      [
        `verified_email_late_${index}`,
        `provider_identity_late_${index}`,
        MEMBER_ACCOUNT_ID,
        email,
        at,
        at,
      ],
    )(sql);
    await run(
      "INSERT INTO email_sign_in_links (id, token_hash, normalized_email, status, created_at, expires_at) VALUES (?, ?, ?, 'pending', ?, ?)",
      [`email_sign_in_late_${index}`, `hash_late_${index}`, email, at, at],
    )(sql);
  };
}

async function averyMembership(id: string): Promise<Write> {
  const birth = (await opened
    .prepare("SELECT birth_date FROM participants WHERE id = ?")
    .get([avery.participantId])) as { birth_date: string | null };
  const key = await storedChildIdentityKey({
    displayName: avery.displayName,
    birthDate: birth.birth_date,
  });
  const at = stamp();
  return run(
    "INSERT INTO memberships (id, team_id, season_id, member_kind, member_participant_id, status, created_at, updated_at, child_identity_key) VALUES (?, ?, ?, 'participant', ?, 'revoked', ?, ?, ?)",
    [id, coached.teamId, coached.seasonId, avery.participantId, at, at, key],
  );
}

async function capturedConsole(work: () => Promise<void>): Promise<string> {
  const lines: string[] = [];
  const methods = ["log", "info", "warn", "error"] as const;
  const originals = methods.map((method) => console[method]);
  for (const method of methods) {
    console[method] = (...args: unknown[]) => {
      lines.push(args.map((arg) => (arg instanceof Error ? arg.stack : String(arg))).join(" "));
    };
  }
  try {
    await work();
  } finally {
    methods.forEach((method, index) => {
      console[method] = originals[index] ?? console[method];
    });
  }
  return lines.join("\n");
}

describe("erasure retries", () => {
  it("retries once when a foreign key race lands before the first batch", async () => {
    const parent = await cookieFor("parent");
    between.beforeNextBatch(
      GUARDED_BATCH,
      thenBeforeNextBatch(membershipNamingBlake(), removeMembershipNamingBlake),
    );

    const response = await eraseChild(parent, blake);

    expect(between.firedCount()).toBe(2);
    expect(response.status).toBe(200);
    expect(await personRow(BLAKE_PERSON_ID)).toBeUndefined();
  });

  it("throws to the 500 handler when a foreign key fails again on fresh reads, naming no child", async () => {
    await membershipNamingBlake()(opened);
    const parent = await cookieFor("parent");
    let failure: unknown;
    batchStatements.length = 0;

    const logged = await capturedConsole(async () => {
      failure = await eraseChild(parent, blake).then(
        () => undefined,
        (error: unknown) => error,
      );
    });

    expect(batchStatements).toHaveLength(2);
    expect(failure).toMatchObject({ code: "SQLITE_CONSTRAINT_FOREIGNKEY" });
    expect(
      String((failure as Error).stack)
        .toLowerCase()
        .includes("blake"),
    ).toBe(false);
    expect(await personRow(BLAKE_PERSON_ID)).toEqual({
      display_name: blake.displayName,
      status: "active",
    });
    expect(logged.toLowerCase().includes("blake")).toBe(false);
  });

  it("answers the old 404 when the child's evidence changes on both tries", async () => {
    const parent = await cookieFor("parent");
    between.beforeNextBatch(
      GUARDED_BATCH,
      thenBeforeNextBatch(
        await averyMembership("membership_churn_one"),
        await averyMembership("membership_churn_two"),
      ),
    );

    const response = await eraseChild(parent, avery);

    expect(between.firedCount()).toBe(2);
    expect(response.status).toBe(404);
    expect(JSON.parse(response.body)).toEqual(participantNotFound);
    expect((await databaseText()).includes(avery.displayName)).toBe(true);
  });

  it("answers a try-again 409 when the account's evidence changes on both tries", async () => {
    const member = await cookieFor("team-member");
    between.beforeNextBatch(GUARDED_BATCH, thenBeforeNextBatch(verifiedEmail(1), verifiedEmail(2)));

    const response = await eraseAccount(member);

    expect(between.firedCount()).toBe(2);
    expect(response.status).toBe(409);
    expect(JSON.parse(response.body)).toEqual({
      error: ACCOUNT_ERASE_INTERRUPTED,
      soleOwnerTeams: [],
      soleGuardianOf: [],
    });
    expect(await personRow("person_seed_team_member")).toEqual({
      display_name: "Max Member",
      status: "active",
    });
  });

  it("tells the adult to try again when a 409 names nothing blocking", () => {
    expect(accountEraseFailure({ soleOwnerTeams: [], soleGuardianOf: [] })).toBe(
      ACCOUNT_ERASE_RETRY_MESSAGE,
    );
    expect(
      accountEraseFailure({ soleOwnerTeams: [{ id: "team", name: "Comets" }], soleGuardianOf: [] }),
    ).toBe(
      "Your account was not erased: you are the only owner of Comets; add another owner or archive the team.",
    );
  });
});

describe("guards with no other coverage", () => {
  it("answers 401 and writes nothing when the actor's account is deactivated before the batch", async () => {
    const member = await cookieFor("team-member");
    between.beforeNextBatch(
      GUARDED_BATCH,
      run("UPDATE accounts SET status = 'disabled' WHERE id = ?", [MEMBER_ACCOUNT_ID]),
    );

    const response = await eraseAccount(member);

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(401);
    expect(await personRow("person_seed_team_member")).toEqual({
      display_name: "Max Member",
      status: "active",
    });
  });

  it("answers 403 and writes nothing when a self-created invitation is accepted before the batch", async () => {
    const parent = await cookieFor("parent");
    const at = stamp();
    between.beforeNextBatch(
      GUARDED_BATCH,
      run(
        "INSERT INTO invitations (id, team_id, invited_role, participant_id, relationship, invitee_label, token_hash, status, created_by_person_id, accepted_by_person_id, created_at, updated_at, expires_at) VALUES ('invitation_self_granted', ?, 'adult', ?, 'parent', 'Self', 'hash_self_granted', 'accepted', 'person_seed_parent', 'person_seed_parent', ?, ?, ?)",
        [coached.teamId, avery.participantId, at, at, at],
      ),
    );

    const response = await eraseChild(parent, avery);

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(403);
    expect((await databaseText()).includes(avery.displayName)).toBe(true);
  });

  it("erases a verified email added before the batch, with its sign-in link", async () => {
    const member = await cookieFor("team-member");
    between.beforeNextBatch(GUARDED_BATCH, verifiedEmail(1));

    const response = await eraseAccount(member);

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(200);
    expect((await databaseText()).includes("late-1@snackday.test")).toBe(false);
  });

  it("answers 409 when the other managing guardian's account is deactivated before the batch", async () => {
    await managingGuardian(
      "guardian_relationship_co_avery",
      "person_dev_second_adult",
      avery.participantId,
    )(opened);
    await managingGuardian(
      "guardian_relationship_co_blake",
      "person_dev_second_adult",
      blake.participantId,
    )(opened);
    const parent = await cookieFor("parent");
    between.beforeNextBatch(
      GUARDED_BATCH,
      run("UPDATE accounts SET status = 'disabled' WHERE id = 'account_dev_second_adult'"),
    );

    const response = await eraseAccount(parent);

    expect(between.firedCount()).toBe(1);
    expect(response.status).toBe(409);
    expect(JSON.parse(response.body)).toEqual({
      error: "account erase blocked",
      soleOwnerTeams: [],
      soleGuardianOf: [
        { participantId: avery.participantId },
        { participantId: blake.participantId },
      ],
    });
    expect(await personRow("person_seed_parent")).toEqual({
      display_name: "Pat Parent",
      status: "active",
    });
  });
});
