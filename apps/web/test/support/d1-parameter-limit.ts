import type { SqlDatabase, SqlStatement } from "@lesto/db";

/** D1 refuses a statement that binds more parameters than this. */
export const D1_BOUND_PARAMETER_LIMIT = 100;

export class TooManyBoundParametersError extends Error {
  constructor(readonly bound: number) {
    super(`A statement bound ${bound} parameters; D1 accepts at most ${D1_BOUND_PARAMETER_LIMIT}.`);
    this.name = "TooManyBoundParametersError";
  }
}

function refuseOverLimit(params: readonly unknown[] | undefined): void {
  const bound = params?.length ?? 0;
  if (bound > D1_BOUND_PARAMETER_LIMIT) throw new TooManyBoundParametersError(bound);
}

function limitedStatement(statement: SqlStatement): SqlStatement {
  return {
    run: async (params) => {
      refuseOverLimit(params);
      return statement.run(params);
    },
    get: async (params) => {
      refuseOverLimit(params);
      return statement.get(params);
    },
    all: async (params) => {
      refuseOverLimit(params);
      return statement.all(params);
    },
  };
}

/**
 * Wraps a SQLite handle so every statement, alone or in a batch, fails the way
 * D1 does when it binds more than 100 parameters. SQLite itself accepts far more.
 */
export function d1ParameterLimit(sql: SqlDatabase): SqlDatabase {
  return {
    ...(sql.dialect === undefined ? {} : { dialect: sql.dialect }),
    exec: (text) => sql.exec(text),
    prepare: (text) => limitedStatement(sql.prepare(text)),
    transaction: (fn) => sql.transaction((tx) => fn(d1ParameterLimit(tx))),
    batch: async (statements) => {
      for (const statement of statements) refuseOverLimit(statement.params);
      return sql.batch(statements);
    },
  };
}
