/**
 * Every write is a named command: decode the input, check permission, run in one transaction with
 * its audit entry and reference changes, then publish events after commit. Nothing else writes.
 */
import { actorUserId, CurrentActor } from "@audit/domain/actor"
import { ValidationError } from "@audit/domain/errors"
import type { UserId } from "@audit/domain/ids"
import { Context, Effect, Schema } from "effect"
import { EventBus } from "./shared/event-bus.ts"
import { Transactions } from "./shared/transactions.ts"
import { CommandScope, TrailStore, writeTrail } from "./trail.ts"

export interface CommandSpec<I, IE, O, OE, E, R, EA, RA> {
  readonly input: Schema.Codec<I, IE>
  readonly output: Schema.Codec<O, OE>
  /** Permission check, before the transaction. */
  readonly authorize: (input: I) => Effect.Effect<void, EA, RA>
  /** The change itself; runs inside the transaction. */
  readonly run: (input: I) => Effect.Effect<O, E, R>
}

export interface ExecuteOptions {
  /** Safe client retries: the same key from the same actor returns the stored result for 24 h. */
  readonly idempotencyKey?: string
}

export interface Command<Name extends string, I, IE, O, E, R> {
  readonly name: Name
  readonly input: Schema.Codec<I, IE>
  readonly output: Schema.Codec<O, unknown>
  readonly execute: (input: I, options?: ExecuteOptions) => Effect.Effect<O, E, R>
  /** For untrusted callers (AI tools): decodes first, failing with `ValidationError`. */
  readonly executeUnknown: (
    input: unknown,
    options?: ExecuteOptions,
  ) => Effect.Effect<O, E | ValidationError, R>
}

export interface StoredResult {
  /** Name of the command that stored the result. */
  readonly command: string
  /** The command's output, JSON-encoded. */
  readonly result: unknown
}

export interface IdempotentResult extends StoredResult {
  readonly key: string
  readonly actorId: UserId
  readonly expiresAt: Date
}

export interface IdempotencyStoreShape {
  /** The result stored under `key` by `actorId`, unless it expired before `now`. */
  readonly find: (
    actorId: UserId,
    key: string,
    now: Date,
  ) => Effect.Effect<StoredResult | undefined>
  /** Stores a result; keeps the existing one when the key is already taken. */
  readonly save: (entry: IdempotentResult) => Effect.Effect<void>
}

export class IdempotencyStore extends Context.Service<IdempotencyStore, IdempotencyStoreShape>()(
  "@audit/application/IdempotencyStore",
) {}

const IDEMPOTENCY_HOURS = 24

/**
 * Database failures are defects: commands map the ones they expect (e.g. unique clashes) themselves.
 * Matched by tag, so this module needs no database types.
 */
const infraTags = ["SqlError", "EffectDrizzleQueryError", "EffectDrizzleError"] as const
type InfraError = { readonly _tag: (typeof infraTags)[number] }
const isInfraError = (error: unknown): error is InfraError =>
  typeof error === "object" &&
  error !== null &&
  "_tag" in error &&
  (infraTags as ReadonlyArray<unknown>).includes(error._tag)

export const make = <const Name extends string, I, IE, O, OE, E, R, EA, RA>(
  name: Name,
  spec: CommandSpec<I, IE, O, OE, E, R, EA, RA>,
): Command<
  Name,
  I,
  IE,
  O,
  Exclude<E | EA, InfraError>,
  | Exclude<R, CommandScope>
  | RA
  | CurrentActor
  | Transactions
  | IdempotencyStore
  | TrailStore
  | EventBus
> => {
  const outputJson = Schema.toCodecJson(spec.output)

  type Requirements =
    | Exclude<R, CommandScope>
    | RA
    | CurrentActor
    | Transactions
    | IdempotencyStore
    | TrailStore
    | EventBus
  const execute = (
    input: I,
    options?: ExecuteOptions,
  ): Effect.Effect<O, Exclude<E | EA, InfraError>, Requirements> =>
    Effect.gen(function* () {
      const actor = yield* CurrentActor
      const transactions = yield* Transactions
      const idempotency = yield* IdempotencyStore
      const bus = yield* EventBus

      yield* spec.authorize(input)

      const userId = actorUserId(actor)
      const key =
        options?.idempotencyKey !== undefined && userId !== null ? options.idempotencyKey : null
      if (key !== null && userId !== null) {
        const stored = yield* idempotency.find(userId, key, new Date())
        if (stored !== undefined && stored.command === name) {
          return yield* Schema.decodeUnknownEffect(outputJson)(stored.result).pipe(Effect.orDie)
        }
      }

      const scope = CommandScope.of({ name, events: [], trailEntries: 0 })
      const result = yield* transactions.withTransaction(
        Effect.gen(function* () {
          const output = yield* spec.run(input)
          if (scope.trailEntries === 0) yield* writeTrail({ action: name })
          if (key !== null && userId !== null) {
            const encoded = yield* Schema.encodeEffect(outputJson)(output).pipe(Effect.orDie)
            yield* idempotency.save({
              key,
              actorId: userId,
              command: name,
              result: encoded,
              expiresAt: new Date(Date.now() + IDEMPOTENCY_HOURS * 3_600_000),
            })
          }
          return output
        }).pipe(Effect.provideService(CommandScope, scope)),
      )
      yield* bus.publish(scope.events)
      return result
    }).pipe(
      // Infrastructure failures become defects; the cast drops them from the error type.
      Effect.catchIf(isInfraError, (error) => Effect.die(error)),
      Effect.withSpan(`command ${name}`),
    ) as Effect.Effect<O, Exclude<E | EA, InfraError>, Requirements>

  return {
    name,
    input: spec.input,
    output: spec.output as Schema.Codec<O, unknown>,
    execute,
    executeUnknown: (input, options) =>
      Schema.decodeUnknownEffect(spec.input)(input).pipe(
        Effect.mapError((issue) => new ValidationError({ message: issue.message })),
        Effect.flatMap((decoded) => execute(decoded, options)),
      ),
  }
}
