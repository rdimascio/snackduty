import { createTableSql, defineTable, dropTableSql, text } from "@lesto/db";
import type { MigrationEntry } from "@lesto/migrate";
import { accounts, people } from "./identity";
import { teams, seasons } from "./teams";
import { eventSeries } from "./occurrence-access";
import { dutySlots } from "./duties";

export const EVENT_CREATION_RECEIPTS_TABLE = "event_creation_receipts";
export const EVENT_CREATION_RECEIPTS_REQUEST_INDEX = "event_creation_receipts_request_idx";

export const eventCreationReceipts = defineTable(EVENT_CREATION_RECEIPTS_TABLE, {
  id: text("id").primaryKey(),
  actorAccountId: text("actor_account_id")
    .notNull()
    .references(() => accounts.id),
  actorPersonId: text("actor_person_id")
    .notNull()
    .references(() => people.id),
  teamId: text("team_id")
    .notNull()
    .references(() => teams.id),
  seasonId: text("season_id")
    .notNull()
    .references(() => seasons.id),
  requestId: text("request_id").notNull(),
  requestHash: text("request_hash").notNull(),
  seriesId: text("series_id")
    .notNull()
    .references(() => eventSeries.id),
  dutySlotId: text("duty_slot_id").references(() => dutySlots.id),
  createdAt: text("created_at").notNull(),
});
export const createEventCreationReceipts: MigrationEntry = {
  version: "013_create_event_creation_receipts",
  migration: {
    async up(schema) {
      await schema.execute(createTableSql(eventCreationReceipts, schema.dialect));
      await schema.execute(
        `CREATE UNIQUE INDEX ${EVENT_CREATION_RECEIPTS_REQUEST_INDEX} ON ${EVENT_CREATION_RECEIPTS_TABLE} (actor_account_id, team_id, season_id, request_id)`,
      );
    },
    async down(schema) {
      await schema.execute(dropTableSql(eventCreationReceipts));
    },
  },
};
