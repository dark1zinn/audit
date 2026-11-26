/**
 * Identifier generation. Ids are time-ordered UUIDv7, so rows created later sort later.
 */
import { Context, Effect } from "effect"

export interface IdGeneratorShape {
  readonly uuidV7: () => string
}

export class IdGenerator extends Context.Service<IdGenerator, IdGeneratorShape>()(
  "@audit/application/IdGenerator",
) {}

/** A fresh UUIDv7 typed as the given branded id. */
export const newId = <Id extends string>(): Effect.Effect<Id, never, IdGenerator> =>
  Effect.gen(function* () {
    const ids = yield* IdGenerator
    return ids.uuidV7() as Id
  })
