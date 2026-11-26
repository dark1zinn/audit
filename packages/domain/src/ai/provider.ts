/**
 * Facts about AI providers that do not depend on how they are reached.
 */
import type { Redacted } from "effect"
import type { AiProviderKind } from "./schema.ts"

/** What a provider connection needs; the decrypted key only lives here, never in the domain view. */
export interface ProviderConfig {
  readonly kind: AiProviderKind
  readonly apiKey: Redacted.Redacted<string> | null
  readonly baseUrl: string | null
  readonly chatModel: string
  readonly embeddingModel: string | null
  readonly embeddingDimensions: number | null
}

/** Google's Gemini endpoint, which speaks the OpenAI-compatible protocol. */
export const GOOGLE_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai/"

/** Kinds whose embedding endpoint can be called. */
export const supportsEmbeddings = (kind: AiProviderKind): boolean =>
  kind === "openai" || kind === "google" || kind === "openai_compatible"
