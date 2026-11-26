/**
 * The chat and embedding models a feature talks to. Tests replace the service with deterministic
 * fakes so no request leaves the process.
 */
import type { AiUnavailable } from "@audit/domain/ai/errors"
import type { ProviderConfig } from "@audit/domain/ai/provider"
import { Context, type Layer } from "effect"
import type * as EmbeddingModel from "effect/ai/EmbeddingModel"
import type * as LanguageModel from "effect/ai/LanguageModel"

export interface AiModelsShape {
  readonly language: (
    config: ProviderConfig,
  ) => Layer.Layer<LanguageModel.LanguageModel, AiUnavailable>
  readonly embedding: (
    config: ProviderConfig,
  ) => Layer.Layer<EmbeddingModel.EmbeddingModel, AiUnavailable>
}

export class AiModels extends Context.Service<AiModels, AiModelsShape>()(
  "@audit/application/AiModels",
) {}
