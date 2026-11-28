/**
 * Transactions over the shared `SqlClient`. Drizzle runs on the same `PgClient`, which finds the
 * transaction connection from the running fiber, so every adapter query inside joins it.
 *
 * An outermost transaction aborted by a deadlock (SQLSTATE 40P01) or a serialization failure
 * (40001) is retried from the start, up to `ATTEMPTS` runs with a short random pause; then it fails
 * with `Conflict`. Nested transactions are savepoints: retrying one cannot recover the aborted
 * outer transaction, so only the outermost call retries.
 */
import { Transactions } from "@audit/application/shared/transactions"
import { Conflict } from "@audit/domain/errors"
import { Cause, Effect, Layer, Option } from "effect"
import { SqlClient, SqlError } from "effect/sql"
import { hasSqlState } from "./errors.ts"

const ATTEMPTS = 3
const RETRYABLE_STATES = ["40P01", "40001"] as const

/** True when the failure is (or wraps) a deadlock or serialization failure, and nothing else. */
const collided = (cause: Cause.Cause<unknown>): boolean =>
  !Cause.hasInterruptsOnly(cause) && hasSqlState(cause, RETRYABLE_STATES)

export const TransactionsLive = Layer.effect(
  Transactions,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    return Transactions.of({
      withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.gen(function* () {
          // Begin/commit failures are defects; the cast drops `SqlError` from the error type.
          const once = sql
            .withTransaction(effect)
            .pipe(
              Effect.catchIf(SqlError.isSqlError, (error) => Effect.die(error)),
            ) as Effect.Effect<A, E, R>
          if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) return yield* once
          const attempt = (run: number): Effect.Effect<A, E | Conflict, R> =>
            once.pipe(
              Effect.catchCause((cause) =>
                !collided(cause)
                  ? Effect.failCause(cause)
                  : run < ATTEMPTS
                    ? Effect.sleep(`${10 + Math.floor(Math.random() * 40)} millis`).pipe(
                        Effect.andThen(attempt(run + 1)),
                      )
                    : Effect.fail(
                        new Conflict({ message: "The change collided with another; try again" }),
                      ),
              ),
            )
          return yield* attempt(1)
        }),
    })
  }),
)
