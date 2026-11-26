/**
 * Database transactions. Persistence ports called inside `withTransaction` join the transaction,
 * because the connection follows the running fiber.
 */
import { Context, type Effect } from "effect"

export interface TransactionsShape {
  /** Runs `effect` in one transaction: commits on success, rolls back on failure or defect. */
  readonly withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
}

export class Transactions extends Context.Service<Transactions, TransactionsShape>()(
  "@audit/application/Transactions",
) {}
