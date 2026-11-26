/**
 * UUIDv7 ids from Bun's generator.
 */
import { IdGenerator } from "@audit/application/shared/ids"
import { Layer } from "effect"

export const idGeneratorLayer = Layer.succeed(IdGenerator, {
  uuidV7: () => Bun.randomUUIDv7(),
})
