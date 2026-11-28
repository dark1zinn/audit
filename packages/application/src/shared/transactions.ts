/**
 * Database transactions. Persistence ports called inside `withTransaction` join the transaction,
 * because the connection follows the running fiber.
 */
import type { Conflict } from "@audit/domain/errors"
import { Context, type Effect } from "effect"

export interface TransactionsShape {
  /**
   * Runs `effect` in one transaction: commits on success, rolls back on failure or defect. An
   * outermost transaction that loses a deadlock or a serialization check is run again from the
   * start, a few times; when it keeps colliding it fails with `Conflict`. So `effect` may run more
   * than once: keep its side effects transactional (events are published after commit, jobs are
   * enqueued inside it). Nested calls are savepoints and are never retried on their own.
   */
  readonly withTransaction: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | Conflict, R>
}

export class Transactions extends Context.Service<Transactions, TransactionsShape>()(
  "@audit/application/Transactions",
) {}
