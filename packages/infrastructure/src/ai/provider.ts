/**
 * Provider layers: one `LanguageModel` and one `EmbeddingModel` per configured provider. Every
 * kind is reached over HTTP through the `HttpClient` the caller provides, so tests inject a fake
 * at that boundary. Google speaks the OpenAI-compatible protocol at its Gemini endpoint.
 */
import { AiUnavailable } from "@audit/domain/ai/errors"
import { GOOGLE_BASE_URL, type ProviderConfig } from "@audit/domain/ai/provider"
import { ValidationError } from "@audit/domain/errors"
import * as AnthropicClient from "@effect/ai-anthropic/AnthropicClient"
import * as AnthropicLanguageModel from "@effect/ai-anthropic/AnthropicLanguageModel"
import * as CompatClient from "@effect/ai-openai-compat/OpenAiClient"
import * as CompatEmbeddingModel from "@effect/ai-openai-compat/OpenAiEmbeddingModel"
import * as CompatLanguageModel from "@effect/ai-openai-compat/OpenAiLanguageModel"
import * as OpenAiClient from "@effect/ai-openai/OpenAiClient"
import * as OpenAiEmbeddingModel from "@effect/ai-openai/OpenAiEmbeddingModel"
import * as OpenAiLanguageModel from "@effect/ai-openai/OpenAiLanguageModel"
import * as OpenRouterClient from "@effect/ai-openrouter/OpenRouterClient"
import * as OpenRouterLanguageModel from "@effect/ai-openrouter/OpenRouterLanguageModel"
import { Effect, Layer } from "effect"
import * as EmbeddingModel from "effect/ai/EmbeddingModel"
import * as LanguageModel from "effect/ai/LanguageModel"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import { HttpClient, make as makeHttpClient } from "effect/http/HttpClient"
import * as HttpClientError from "effect/http/HttpClientError"
import type * as HttpClientResponse from "effect/http/HttpClientResponse"
import {
  type Resolve,
  hostAddresses,
  isLocalName,
  isPublicAddress,
  normalizeHost,
  resolveHost,
} from "../address.ts"
import { pinnedFetch } from "../pinned-fetch.ts"

const OPENROUTER_REFERRER = "https://github.com/audit"

const NOT_HTTPS = "The base URL must use https"
const NOT_PRIVATE = "The base URL must not point at a private or local address"

const apiKeyOption = (config: ProviderConfig) =>
  config.apiKey === null ? {} : { apiKey: config.apiKey }

const baseUrlOption = (config: ProviderConfig) =>
  config.baseUrl === null ? {} : { apiUrl: config.baseUrl }

/** OpenAI-compatible client for Google (fixed Gemini endpoint) and custom compatible servers. */
const compatClient = (config: ProviderConfig) =>
  CompatClient.layer({
    ...apiKeyOption(config),
    apiUrl: config.kind === "google" ? GOOGLE_BASE_URL : (config.baseUrl ?? undefined),
  })

const failLanguageModel = (message: string) =>
  Layer.effect(LanguageModel.LanguageModel, Effect.fail(new AiUnavailable({ message })))

const failEmbeddingModel = (message: string) =>
  Layer.effect(EmbeddingModel.EmbeddingModel, Effect.fail(new AiUnavailable({ message })))

export const languageModelLayer = (
  config: ProviderConfig,
): Layer.Layer<LanguageModel.LanguageModel, AiUnavailable, HttpClient> => {
  switch (config.kind) {
    case "openai":
      return OpenAiLanguageModel.layer({ model: config.chatModel }).pipe(
        Layer.provide(OpenAiClient.layer({ ...apiKeyOption(config), ...baseUrlOption(config) })),
      )
    case "anthropic":
      return AnthropicLanguageModel.layer({ model: config.chatModel }).pipe(
        Layer.provide(AnthropicClient.layer({ ...apiKeyOption(config), ...baseUrlOption(config) })),
      )
    case "openrouter":
      return OpenRouterLanguageModel.layer({ model: config.chatModel }).pipe(
        Layer.provide(
          OpenRouterClient.layer({
            ...apiKeyOption(config),
            ...baseUrlOption(config),
            siteReferrer: OPENROUTER_REFERRER,
          }),
        ),
      )
    case "google":
    case "openai_compatible":
      if (config.kind === "openai_compatible" && config.baseUrl === null)
        return failLanguageModel("OpenAI-compatible providers need a base URL")
      return CompatLanguageModel.layer({ model: config.chatModel }).pipe(
        Layer.provide(compatClient(config)),
      )
  }
}

/** The embedding model for a provider; fails `AiUnavailable` when the kind has none. */
export const embeddingModelLayer = (
  config: ProviderConfig,
): Layer.Layer<EmbeddingModel.EmbeddingModel, AiUnavailable, HttpClient> => {
  if (config.embeddingModel === null || config.embeddingDimensions === null)
    return failEmbeddingModel("No embedding model is configured")
  const model = config.embeddingModel
  const dimensions = config.embeddingDimensions
  switch (config.kind) {
    case "openai":
      return OpenAiEmbeddingModel.layer({ model, config: { dimensions } }).pipe(
        Layer.provide(OpenAiClient.layer({ ...apiKeyOption(config), ...baseUrlOption(config) })),
      )
    case "google":
    case "openai_compatible":
      if (config.kind === "openai_compatible" && config.baseUrl === null)
        return failEmbeddingModel("OpenAI-compatible providers need a base URL")
      return CompatEmbeddingModel.layer({ model, config: { dimensions } }).pipe(
        Layer.provide(compatClient(config)),
      )
    case "anthropic":
    case "openrouter":
      return failEmbeddingModel(`${config.kind} has no embedding endpoint`)
  }
}

/** The endpoint policy's answer: why the endpoint is refused, or the address to connect to. */
type EndpointCheck =
  | { readonly problem: string }
  | {
      /** The checked address requests must connect to; absent when any address is allowed. */
      readonly address: string | undefined
    }

/**
 * Rejects URLs that carry credentials, are not https, or (unless `allowPrivate`) reach a
 * non-public address. Every address a name resolves to must be public, and a name that does not
 * resolve is rejected. With `allowPrivate`, plain http is also accepted when the host is local or
 * private (self-hosted model servers rarely have TLS), never for a public host, where the API key
 * would travel in cleartext.
 */
const checkEndpoint = async (
  raw: string,
  options: { readonly allowPrivate: boolean; readonly resolve?: Resolve },
): Promise<EndpointCheck> => {
  if (!URL.canParse(raw)) return { problem: "The base URL is not a valid URL" }
  const url = new URL(raw)
  if (url.protocol !== "https:" && url.protocol !== "http:") return { problem: NOT_HTTPS }
  if (url.username !== "" || url.password !== "") {
    return { problem: "The base URL must not contain credentials" }
  }
  if (url.protocol === "https:" && options.allowPrivate) return { address: undefined }
  if (url.protocol === "http:" && !options.allowPrivate) return { problem: NOT_HTTPS }

  const host = normalizeHost(url.hostname)
  const local = isLocalName(host)
  const addresses = local ? [] : await hostAddresses(host, options.resolve ?? resolveHost)
  if (url.protocol === "http:") {
    const privateHost =
      local || (addresses.length > 0 && addresses.every((address) => !isPublicAddress(address)))
    return privateHost ? { address: addresses[0] } : { problem: NOT_HTTPS }
  }
  if (local) return { problem: NOT_PRIVATE }
  if (addresses.length === 0) return { problem: "The base URL host could not be resolved" }
  return addresses.every(isPublicAddress) ? { address: addresses[0] } : { problem: NOT_PRIVATE }
}

/** Why a provider endpoint may not be contacted (see `checkEndpoint`), or null when it may. */
export const endpointProblem = async (
  raw: string,
  options: { readonly allowPrivate: boolean; readonly resolve?: Resolve },
): Promise<string | null> => {
  const check = await checkEndpoint(raw, options)
  return "problem" in check ? check.problem : null
}

/** Rejects a base URL that `endpointProblem` refuses; the message is shown to the admin. */
export const validateBaseUrl = (
  raw: string,
  options: { readonly allowPrivate: boolean; readonly resolve?: Resolve },
): Effect.Effect<void, ValidationError> =>
  Effect.promise(() => endpointProblem(raw, options)).pipe(
    Effect.flatMap((problem) =>
      problem === null ? Effect.void : Effect.fail(new ValidationError({ message: problem })),
    ),
  )

/**
 * Checks every request against the endpoint policy right before it is sent. The base URL was
 * validated when it was saved, but DNS may have moved it onto a private address since then. The
 * request then connects to the address this check accepted (keeping the Host header and TLS
 * server name), so a second lookup at connect time cannot rebind it elsewhere.
 */
export const guardedHttp = (
  http: HttpClient,
  options: { readonly allowPrivate: boolean; readonly resolve?: Resolve },
): HttpClient =>
  makeHttpClient(
    (
      request,
    ): Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError> =>
      Effect.gen(function* () {
        const check = yield* Effect.promise(() => checkEndpoint(request.url, options))
        if ("problem" in check) {
          return yield* new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, description: check.problem }),
          })
        }
        if (check.address === undefined) return yield* http.execute(request)
        const base = yield* FetchHttpClient.Fetch
        const pinned = Object.assign(pinnedFetch(check.address, base), {
          preconnect: base.preconnect,
        })
        return yield* http
          .execute(request)
          .pipe(Effect.provideService(FetchHttpClient.Fetch, pinned))
      }),
  )
