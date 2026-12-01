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

/** Whether `error` is any one of `indexes` refusing a row. */
export function isUniqueViolationOf(error: unknown, indexes: readonly UniqueIndex[]): boolean {
  return indexes.some(({ table, index }) => isUniqueViolation(error, table, index));
}
