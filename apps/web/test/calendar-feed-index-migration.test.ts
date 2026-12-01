import { installSessionSchema } from "@lesto/auth";
import type { SqlDatabase } from "@lesto/db";
import { Migrator } from "@lesto/migrate";
import { openSqlite } from "@lesto/runtime";
import { afterEach, describe, expect, it } from "vitest";

import { addCalendarFeedOneActiveIndex } from "../app/lib/server/calendar-feeds";
import { applicationMigrations } from "../app/lib/server/composition";
import { moveLessonRequestEmailToRows } from "../app/coach/lesson-requests";
import { moveInvitationEmailToRows } from "../app/lib/server/invitation-sends";
import { addInvitationAcceptMarkers } from "../app/lib/server/invitations";
import { SNACKDAY_ORGANIZATION_ID } from "../app/lib/server/organizations";

const handles: (() => void)[] = [];

afterEach(() => {
  for (const close of handles.splice(0)) close();
});

const OWNER = "person_feed_index_owner";
const TEAM = "team_feed_index";
const OLDER = "2026-11-20T12:00:00.000Z";
const NEWER = "2026-11-21T12:00:00.000Z";

async function beforeIndex(): Promise<SqlDatabase> {
  const { db: sql, close } = await openSqlite(":memory:");
  handles.push(close);
  await installSessionSchema(sql);
  const before = applicationMigrations.filter(
    (migration) => migration.version !== addCalendarFeedOneActiveIndex.version,
  );
  await new Migrator(sql, before, { dialect: "sqlite" }).migrate();
  await sql
    .prepare(
      "INSERT INTO people (id, display_name, status, created_at, updated_at) VALUES (?, 'Feed owner', 'active', ?, ?)",
    )
    .run([OWNER, OLDER, OLDER]);
  await sql
    .prepare(
      "INSERT INTO teams (id, name, status, created_by_person_id, created_at, updated_at, organization_id) VALUES (?, 'Feed team', 'active', ?, ?, ?, ?)",
    )
    .run([TEAM, OWNER, OLDER, OLDER, SNACKDAY_ORGANIZATION_ID]);
  return sql;
}

async function insertFeed(sql: SqlDatabase, id: string, status: string, updatedAt: string) {
  await sql
    .prepare(
      "INSERT INTO calendar_feed_tokens (id, team_id, person_id, token_hash, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run([id, TEAM, OWNER, `hash_${id}`, status, updatedAt, updatedAt]);
}

function feedStates(sql: SqlDatabase) {
  return sql.prepare("SELECT id, status FROM calendar_feed_tokens ORDER BY id").all([]);
}

describe("the one-active-feed index migration", () => {
  it("keeps the newest active feed, revokes the older ones, then refuses a second", async () => {
    const sql = await beforeIndex();
    await insertFeed(sql, "feed_a_older", "active", OLDER);
    await insertFeed(sql, "feed_b_newer", "active", NEWER);
    await insertFeed(sql, "feed_c_revoked", "revoked", NEWER);

    await new Migrator(sql, applicationMigrations, { dialect: "sqlite" }).migrate();

    expect(await feedStates(sql)).toEqual([
      { id: "feed_a_older", status: "revoked" },
      { id: "feed_b_newer", status: "active" },
      { id: "feed_c_revoked", status: "revoked" },
    ]);
    await expect(insertFeed(sql, "feed_d_second", "active", NEWER)).rejects.toThrow(
      /UNIQUE constraint failed: calendar_feed_tokens\./u,
    );
    await insertFeed(sql, "feed_e_revoked", "revoked", NEWER);
  });

  it("rolls back to no index", async () => {
    const sql = await beforeIndex();
    const migrator = new Migrator(sql, applicationMigrations, { dialect: "sqlite" });
    await migrator.migrate();

    expect(await migrator.rollback()).toBe(moveInvitationEmailToRows.version);
    expect(await migrator.rollback()).toBe(moveLessonRequestEmailToRows.version);
    expect(await migrator.rollback()).toBe(addInvitationAcceptMarkers.version);
    expect(await migrator.rollback()).toBe(addCalendarFeedOneActiveIndex.version);
    await insertFeed(sql, "feed_a", "active", OLDER);
    await insertFeed(sql, "feed_b", "active", NEWER);
  });
});
