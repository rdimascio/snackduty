import { rawChanges } from "@lesto/db";
import type { BatchQuery, InferRow, Table } from "@lesto/db";

/** D1 refuses a statement that binds more parameters than this. */
export const D1_MAX_BOUND_PARAMETERS = 100;

export class TooManyColumnsError extends Error {
  constructor(table: string) {
    super(`One ${table} row binds more parameters than one statement may.`);
    this.name = "TooManyColumnsError";
  }
}

function quoted(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

/** How many rows of `table` one INSERT may carry and stay within `maxParameters`. */
export function rowsPerInsert(table: Table, maxParameters: number = D1_MAX_BOUND_PARAMETERS) {
  const perStatement = Math.floor(maxParameters / Object.keys(table.byKey).length);
  if (perStatement < 1) throw new TooManyColumnsError(table.tableName);
  return perStatement;
}

/**
 * Multi-row INSERTs of `rows` into `table`, for one batch. Each statement binds
 * every column of every row it carries, and carries only as many rows as fit
 * in `maxParameters`.
 */
export function chunkedInsert<T extends Table>(
  table: T,
  rows: readonly InferRow<T>[],
  maxParameters: number = D1_MAX_BOUND_PARAMETERS,
): BatchQuery<{ changes: number }>[] {
  const keys = Object.keys(table.byKey);
  const columns = keys.map((key) => quoted(table.byKey[key]?.name ?? key)).join(", ");
  const placeholders = `(${keys.map(() => "?").join(", ")})`;
  const perStatement = rowsPerInsert(table, maxParameters);
  const statements: BatchQuery<{ changes: number }>[] = [];
  for (let start = 0; start < rows.length; start += perStatement) {
    const chunk = rows.slice(start, start + perStatement);
    statements.push(
      rawChanges(
        `INSERT INTO ${quoted(table.tableName)} (${columns}) VALUES ${chunk.map(() => placeholders).join(", ")}`,
        chunk.flatMap((row) => keys.map((key) => (row as Record<string, unknown>)[key] ?? null)),
      ),
    );
  }
  return statements;
}
