/**
 * Live AI models: the provider layers over the server's `HttpClient`.
 */
import { AiModels } from "@audit/application/ai/models"
import { AppConfig } from "@audit/application/shared/config"
import { Effect, Layer } from "effect"
import { HttpClient } from "effect/http/HttpClient"
import { embeddingModelLayer, guardedHttp, languageModelLayer } from "./provider.ts"

/**
 * Provider layers over the ambient `HttpClient`, with every request checked against the endpoint
 * policy (see `guardedHttp`). The server provides the client; tests replace the service.
 */
export const liveAiModels = Layer.effect(
  AiModels,
  Effect.gen(function* () {
    const config = yield* AppConfig
    const http = yield* HttpClient
    const withHttp = Layer.provide(
      Layer.succeed(HttpClient, guardedHttp(http, { allowPrivate: config.aiAllowPrivateBaseUrl })),
    )
    return AiModels.of({
      language: (provider) => languageModelLayer(provider).pipe(withHttp),
      embedding: (provider) => embeddingModelLayer(provider).pipe(withHttp),
    })
  }),
)
