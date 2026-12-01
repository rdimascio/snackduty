import { errorChain } from "./error-chain";

const POSTGRES_UNIQUE_VIOLATION = "23505";

function postgresTableMatches(
  fields: { readonly table?: unknown; readonly constraint?: unknown },
  table: string,
): boolean {
  return (
    fields.table === table ||
    (typeof fields.constraint === "string" && fields.constraint.includes(table))
  );
}

/**
 * Whether `error`, or a cause under it, is a UNIQUE or primary key index on
 * one of `tables` refusing a row. SQLite and D1 name the table in the message;
 * Postgres names it in the `table` field and the constraint name.
 */
export function isUniqueViolationOn(error: unknown, tables: readonly string[]): boolean {
  return errorChain(error).some((link) => {
    if (!(link instanceof Error)) return false;
    const fields = link as {
      readonly code?: unknown;
      readonly table?: unknown;
      readonly constraint?: unknown;
    };
    return tables.some(
      (table) =>
        link.message.includes(`UNIQUE constraint failed: ${table}.`) ||
        (fields.code === POSTGRES_UNIQUE_VIOLATION && postgresTableMatches(fields, table)),
    );
  });
}
