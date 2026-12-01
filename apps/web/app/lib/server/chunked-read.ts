import { D1_MAX_BOUND_PARAMETERS } from "./chunked-insert";

/** Bound parameters an IN-list read keeps free for its other conditions. */
export const OTHER_CONDITION_PARAMETERS = 10;

/** How many values one IN-list read binds, so the whole statement stays within D1's limit. */
export const IN_LIST_CHUNK_SIZE = D1_MAX_BOUND_PARAMETERS - OTHER_CONDITION_PARAMETERS;

/**
 * Run `read` once per chunk of the distinct `values` and join the rows. A read
 * passes its chunk to one IN list and binds at most `OTHER_CONDITION_PARAMETERS`
 * more values. No values means no query.
 */
export async function readInChunks<V, R>(
  values: readonly V[],
  read: (chunk: readonly V[]) => Promise<readonly R[]>,
): Promise<R[]> {
  const distinct = [...new Set(values)];
  const rows: R[] = [];
  for (let start = 0; start < distinct.length; start += IN_LIST_CHUNK_SIZE) {
    rows.push(...(await read(distinct.slice(start, start + IN_LIST_CHUNK_SIZE))));
  }
  return rows;
}
