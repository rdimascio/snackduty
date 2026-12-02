import { createApp } from "@lesto/kernel";
import { openSqlite } from "@lesto/runtime";
import { lesto } from "@lesto/web";
import { describe, expect, it } from "vitest";

import { applicationMigrations } from "../app/lib/server/composition";
import { SNACKDAY_ORGANIZATION_ID } from "../app/lib/server/organizations";

const MOVED = ["026_move_lesson_request_email_to_rows", "027_move_invitation_email_to_rows"];
const AT = "2026-11-29T10:00:00.000Z";
const LATER = "2026-11-29T11:00:00.000Z";
const EXPIRES = "2026-12-06T10:00:00.000Z";

type Sql = Awaited<ReturnType<typeof openSqlite>>["db"];

async function migrate(sql: Sql, migrations: typeof applicationMigrations) {
  await createApp({ db: sql, app: lesto(), secure: false, migrations: [...migrations] });
}

async function seedBeforeMove(sql: Sql) {
  await sql
    .prepare(
      "INSERT INTO people (id, display_name, status, created_at, updated_at) VALUES ('person_owner', 'Owner', 'active', ?, ?)",
    )
    .run([AT, AT]);
  await sql
    .prepare(
      "INSERT INTO teams (id, name, status, created_by_person_id, created_at, updated_at, organization_id) VALUES ('team_move', 'Move Falcons', 'active', 'person_owner', ?, ?, ?)",
    )
    .run([AT, AT, SNACKDAY_ORGANIZATION_ID]);
  const invitation = (id: string, status: string, tokenHash: string) =>
    sql
      .prepare(
        "INSERT INTO invitations (id, team_id, invited_role, invitee_label, token_hash, status, created_by_person_id, created_at, updated_at, expires_at, recipient_kind, recipient_email) VALUES (?, 'team_move', 'adult', ?, ?, ?, 'person_owner', ?, ?, ?, 'verified_email', 'adult@example.test')",
      )
      .run([id, `Label ${id}`, tokenHash, status, AT, LATER, EXPIRES]);
  const outbox = (id: string, invitationId: string, tokenHash: string, status: string) =>
    sql
      .prepare(
        "INSERT INTO invitation_delivery_outbox (id, invitation_id, delivery_key, token_hash, encrypted_payload, status, created_at, updated_at, queued_at, delivered_at, queued_by_person_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'person_owner')",
      )
      .run([id, invitationId, `key:${id}`, tokenHash, `sealed:${id}`, status, AT, AT, AT]);
  await invitation("invitation_waiting", "pending", "hash-waiting");
  await outbox("outbox_waiting", "invitation_waiting", "hash-waiting", "pending");
  await invitation("invitation_rotated", "pending", "hash-new");
  await outbox("outbox_rotated_old", "invitation_rotated", "hash-old", "pending");
  await outbox("outbox_rotated_new", "invitation_rotated", "hash-new", "delivered");
  await invitation("invitation_revoked", "revoked", "hash-revoked");
  await outbox("outbox_revoked", "invitation_revoked", "hash-revoked", "pending");

  const request = (id: string) =>
    sql
      .prepare(
        "INSERT INTO lesson_requests (id, parent_name, parent_email, player_age, lesson_type, city, preferred_times, created_at) VALUES (?, 'Pat', 'pat@example.test', 9, 'private', 'Irvine', 'Evenings', ?)",
      )
      .run([id, AT]);
  const requestOutbox = (id: string, requestId: string, status: string) =>
    sql
      .prepare(
        "INSERT INTO lesson_request_outbox (id, lesson_request_id, delivery_key, status, created_at, updated_at, queued_at, delivered_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)",
      )
      .run([id, requestId, `lesson-request:${requestId}`, status, AT, AT, AT]);
  await request("lesson_request_waiting");
  await requestOutbox("lesson_outbox_waiting", "lesson_request_waiting", "pending");
  await request("lesson_request_sent");
  await requestOutbox("lesson_outbox_sent", "lesson_request_sent", "delivered");
}

describe("moving email state onto its rows", () => {
  it("keeps every undelivered email as pending on its row and drops both outboxes", async () => {
    const { db: sql } = await openSqlite(":memory:");
    expect(applicationMigrations.slice(-2).map((entry) => entry.version)).toEqual(MOVED);
    await migrate(sql, applicationMigrations.slice(0, -2));
    await seedBeforeMove(sql);

    await migrate(sql, applicationMigrations);

    expect(
      await sql
        .prepare(
          "SELECT id, email_status, email_attempts, email_last_error, email_next_attempt_at FROM lesson_requests ORDER BY id",
        )
        .all(),
    ).toEqual([
      {
        id: "lesson_request_sent",
        email_status: "sent",
        email_attempts: 0,
        email_last_error: null,
        email_next_attempt_at: null,
      },
      {
        id: "lesson_request_waiting",
        email_status: "pending",
        email_attempts: 0,
        email_last_error: null,
        email_next_attempt_at: AT,
      },
    ]);
    expect(
      await sql
        .prepare(
          "SELECT id, email_status, email_attempts, email_payload, email_next_attempt_at FROM invitations ORDER BY id",
        )
        .all(),
    ).toEqual([
      {
        id: "invitation_revoked",
        email_status: "sent",
        email_attempts: 0,
        email_payload: null,
        email_next_attempt_at: null,
      },
      {
        id: "invitation_rotated",
        email_status: "sent",
        email_attempts: 0,
        email_payload: null,
        email_next_attempt_at: null,
      },
      {
        id: "invitation_waiting",
        email_status: "pending",
        email_attempts: 0,
        email_payload: "sealed:outbox_waiting",
        email_next_attempt_at: LATER,
      },
    ]);
    expect(
      await sql
        .prepare(
          "SELECT id, invitation_id, queued_by_person_id, created_at FROM invitation_sends ORDER BY id",
        )
        .all(),
    ).toEqual(
      [
        ["outbox_revoked", "invitation_revoked"],
        ["outbox_rotated_new", "invitation_rotated"],
        ["outbox_rotated_old", "invitation_rotated"],
        ["outbox_waiting", "invitation_waiting"],
      ].map(([id, invitationId]) => ({
        id,
        invitation_id: invitationId,
        queued_by_person_id: "person_owner",
        created_at: AT,
      })),
    );
    expect(
      await sql
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('lesson_request_outbox', 'invitation_delivery_outbox')",
        )
        .all(),
    ).toEqual([]);
  });

  it("refuses an email status outside the known set", async () => {
    const { db: sql } = await openSqlite(":memory:");
    await migrate(sql, applicationMigrations);

    await expect(
      sql
        .prepare(
          "INSERT INTO lesson_requests (id, parent_name, parent_email, player_age, lesson_type, city, preferred_times, created_at, email_status) VALUES ('x', 'Pat', 'pat@example.test', 9, 'private', 'Irvine', 'Evenings', ?, 'cancelled')",
        )
        .run([AT]),
    ).rejects.toThrow();
  });
});
