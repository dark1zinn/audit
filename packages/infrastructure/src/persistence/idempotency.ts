/**
 * Stored command results for idempotent client retries (`idempotency_keys`).
 */
import { IdempotencyStore } from "@audit/application/command"
import { idempotencyKeys } from "@audit/db/schema"
import { and, eq, gt } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { Db } from "../database.ts"

export const IdempotencyStoreLive = Layer.effect(
  IdempotencyStore,
  Effect.gen(function* () {
    const db = yield* Db
    return IdempotencyStore.of({
      find: (actorId, key, now) =>
        db
          .select({ command: idempotencyKeys.command, result: idempotencyKeys.result })
          .from(idempotencyKeys)
          .where(
            and(
              eq(idempotencyKeys.actorId, actorId),
              eq(idempotencyKeys.key, key),
              gt(idempotencyKeys.expiresAt, now),
            ),
          )
          .pipe(
            Effect.map((rows) => rows[0]),
            Effect.orDie,
          ),
      save: (entry) =>
        db
          .insert(idempotencyKeys)
          .values({
            key: entry.key,
            actorId: entry.actorId,
            command: entry.command,
            result: entry.result,
            expiresAt: entry.expiresAt,
          })
          .onConflictDoNothing()
          .pipe(Effect.asVoid, Effect.orDie),
    })
  }),
)
