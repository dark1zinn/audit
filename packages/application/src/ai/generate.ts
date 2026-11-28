/**
 * One structured model call behind the AI gate, for background work (doc upkeep, digests). The
 * gate runs first, so a refusal happens before any provider call. Usage is recorded per call.
 */
import type { AiFeatureFlags } from "@audit/domain/ai/schema"
import { AiUnavailable } from "@audit/domain/ai/errors"
import type { UserId } from "@audit/domain/ids"
import * as LanguageModel from "effect/ai/LanguageModel"
import { Effect, Schema } from "effect"
import { loadAiContext } from "./guard.ts"
import { AiModels } from "./models.ts"
import { meteredCall, reportedTokens } from "./usage.ts"

export const generateStructured = <A, I extends Record<string, unknown>>(
  userId: UserId,
  feature: keyof AiFeatureFlags,
  prompt: string,
  schema: Schema.Codec<A, I>,
) =>
  Effect.gen(function* () {
    const loaded = yield* loadAiContext(userId, feature)
    const models = yield* AiModels
    const response = yield* meteredCall(
      {
        userId,
        providerId: loaded.providerId,
        feature,
        model: loaded.config.chatModel,
        settings: loaded.settings,
      },
      prompt,
      LanguageModel.generateObject({
        prompt,
        schema,
        objectName: feature,
      }).pipe(
        Effect.mapError((error) => new AiUnavailable({ message: error.message })),
        Effect.provide(models.language(loaded.config)),
      ),
      (result) => reportedTokens(result.usage),
    )
    return response.value
  })
