/**
 * Claimed `Idempotency-Key`s and their command results (`idempotency_keys`).
 */
import { IdempotencyStore } from "@audit/application/command"
import { idempotencyKeys } from "@audit/db/schema"
import { and, eq, sql } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { Db } from "../database.ts"

/** Expired keys deleted per claim; enough to outpace the rate keys are created. */
const PURGE_BATCH = 100

export const IdempotencyStoreLive = Layer.effect(
  IdempotencyStore,
  Effect.gen(function* () {
    const db = yield* Db
    return IdempotencyStore.of({
      claim: (claim) =>
        Effect.gen(function* () {
          // Rows another transaction is taking over are skipped, so purging never waits.
          yield* db.execute(sql`
            delete from idempotency_keys where (actor_id, key) in (
              select actor_id, key from idempotency_keys
              where expires_at <= ${claim.now}
                and not (actor_id = ${claim.actorId} and key = ${claim.key})
              limit ${PURGE_BATCH}
              for update skip locked)`)
          // Inserting blocks while another transaction holds the same key; an expired row is
          // taken over in place.
          const claimed = yield* db
            .insert(idempotencyKeys)
            .values({
              key: claim.key,
              actorId: claim.actorId,
              command: claim.command,
              fingerprint: claim.fingerprint,
              result: null,
              expiresAt: claim.expiresAt,
            })
            .onConflictDoUpdate({
              target: [idempotencyKeys.actorId, idempotencyKeys.key],
              set: {
                command: claim.command,
                fingerprint: claim.fingerprint,
                result: null,
                expiresAt: claim.expiresAt,
              },
              setWhere: sql`${idempotencyKeys.expiresAt} <= ${claim.now}`,
            })
            .returning({ key: idempotencyKeys.key })
          if (claimed.length > 0) return { _tag: "Claimed" } as const
          const [held] = yield* db
            .select({ fingerprint: idempotencyKeys.fingerprint, result: idempotencyKeys.result })
            .from(idempotencyKeys)
            .where(
              and(eq(idempotencyKeys.actorId, claim.actorId), eq(idempotencyKeys.key, claim.key)),
            )
          if (held === undefined) return yield* Effect.die(new Error("idempotency key vanished"))
          return { _tag: "Taken", fingerprint: held.fingerprint, result: held.result } as const
        }).pipe(Effect.orDie),
      complete: (actorId, key, result) =>
        db
          .update(idempotencyKeys)
          .set({ result })
          .where(and(eq(idempotencyKeys.actorId, actorId), eq(idempotencyKeys.key, key)))
          .pipe(Effect.asVoid, Effect.orDie),
    })
  }),
)
