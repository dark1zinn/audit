/**
 * Transactions over the shared `SqlClient`. Drizzle runs on the same `PgClient`, which finds the
 * transaction connection from the running fiber, so every adapter query inside joins it.
 */
import { Transactions } from "@audit/application/shared/transactions"
import { Effect, Layer } from "effect"
import { SqlClient, SqlError } from "effect/sql"

export const TransactionsLive = Layer.effect(
  Transactions,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    return Transactions.of({
      // Begin/commit failures are defects; the cast drops `SqlError` from the error type.
      withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        sql
          .withTransaction(effect)
          .pipe(Effect.catchIf(SqlError.isSqlError, (error) => Effect.die(error))) as Effect.Effect<
          A,
          E,
          R
        >,
    })
  }),
)
