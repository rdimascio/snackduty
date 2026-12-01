import { errorChain } from "./error-chain";

const POSTGRES_UNIQUE_VIOLATION = "23505";

/** A UNIQUE or primary key index, by its table and its Postgres constraint name. */
export interface UniqueIndex {
  readonly table: string;
  readonly index: string;
}

/**
 * Whether `error`, or a cause under it, is the UNIQUE index `index` on `table`
 * refusing a row. SQLite and D1 name the table in their message; Postgres
 * names the index in its `constraint` field and its message.
 */
export function isUniqueViolation(error: unknown, table: string, index: string): boolean {
  return errorChain(error).some((link) => {
    if (!(link instanceof Error)) return false;
    const fields = link as { readonly code?: unknown; readonly constraint?: unknown };
    const sqlite = link.message.includes(`UNIQUE constraint failed: ${table}.`);
    const postgres =
      fields.code === POSTGRES_UNIQUE_VIOLATION &&
      (fields.constraint === index || link.message.includes(`"${index}"`));
    return sqlite || postgres;
  });
}

const POSTGRES_FOREIGN_KEY_VIOLATION = "23503";
const SQLITE_FOREIGN_KEY_VIOLATION = "FOREIGN KEY constraint failed";

/**
 * Whether `error`, or a cause under it, is a foreign key refusing a write to
 * one of `tables`. SQLite and D1 do not name the table, so a caller passes
 * only the tables its own statement writes.
 */
export function isForeignKeyViolation(error: unknown, tables: readonly string[]): boolean {
  return errorChain(error).some((link) => {
    if (!(link instanceof Error)) return false;
    const fields = link as { readonly code?: unknown; readonly table?: unknown };
    const sqlite = link.message.includes(SQLITE_FOREIGN_KEY_VIOLATION);
    const postgres =
      fields.code === POSTGRES_FOREIGN_KEY_VIOLATION &&
      typeof fields.table === "string" &&
      tables.includes(fields.table);
    return sqlite || postgres;
  });
}

/** Whether `error` is any one of `indexes` refusing a row. */
export function isUniqueViolationOf(error: unknown, indexes: readonly UniqueIndex[]): boolean {
  return indexes.some(({ table, index }) => isUniqueViolation(error, table, index));
}
