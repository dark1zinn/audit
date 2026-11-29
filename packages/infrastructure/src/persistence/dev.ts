/**
 * Demo seed reads over Postgres.
 */
import { DevReads, type SeedCounts } from "@audit/application/dev/ports"
import type { UserId } from "@audit/domain/ids"
import { Effect, Layer } from "effect"
import { SqlClient } from "effect/sql"

export const DevReadsLive = Layer.effect(
  DevReads,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    return DevReads.of({
      countSeedContent: () =>
        sql<SeedCounts>`
          select
            (select count(*)::int from workspace_members) as members,
            (select count(*)::int from projects) as projects,
            (select count(*)::int from tasks) as tasks,
            (select count(*)::int from docs) as docs,
            (select count(*)::int from messages) as messages,
            (select count(*)::int from events) as events`.pipe(
          Effect.map((rows) => rows[0]),
          Effect.orDie,
        ),
      findOwnerId: () =>
        sql<{ readonly id: UserId }>`
          select user_id as id from workspace_members where role = 'owner' limit 1`.pipe(
          Effect.map((rows) => rows[0]?.id),
          Effect.orDie,
        ),
    })
  }),
)
