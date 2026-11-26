/**
 * Every Postgres persistence adapter. Requires `Db` and `SqlClient` from `databaseLayer`.
 */
import { Layer } from "effect"
import { AuthzLive } from "./authz.ts"
import { EntityStoreLive } from "./entities.ts"
import { IdempotencyStoreLive } from "./idempotency.ts"
import { NotificationReadsLive, NotificationStoreLive } from "./notifications.ts"
import { ReferenceStoreLive } from "./references.ts"
import { TrailStoreLive } from "./trail.ts"
import { TransactionsLive } from "./transactions.ts"

export const PersistenceLive = Layer.mergeAll(
  TransactionsLive,
  AuthzLive,
  EntityStoreLive,
  IdempotencyStoreLive,
  ReferenceStoreLive,
  TrailStoreLive,
  NotificationStoreLive,
  NotificationReadsLive,
)
