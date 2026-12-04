import { d1ToSqlDatabase } from "@lesto/cloudflare";

import { BATCH_GUARD_TABLE } from "../../app/lib/server/authorization";
import { createEdgeWorker } from "../../edge/worker";
import { batchInterference } from "../support/batch-interference";
import { GUARD_PROOF_MEMBERSHIP_ID } from "../support/worker-vars";

/**
 * The production Worker entry over the real D1 binding, except that the first
 * guarded batch after boot finds the co-coach already downgraded: the write the
 * policy approved must then roll back on D1 as one unit.
 */
export default createEdgeWorker({
  openSql: (env) => {
    const interference = batchInterference(d1ToSqlDatabase(env.DB));
    interference.beforeNextBatch(BATCH_GUARD_TABLE, async (sql) => {
      await sql
        .prepare("UPDATE adult_memberships SET role = 'adult' WHERE id = ?")
        .run([GUARD_PROOF_MEMBERSHIP_ID]);
    });
    return interference.sql;
  },
});
