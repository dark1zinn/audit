/** The workspace's AI configuration: one singleton row, read with safe defaults when absent. */
import type { AiFeatureFlags, AiSettings, AiSettingsInput } from "@audit/domain/ai/schema"
import { Effect } from "effect"
import { AiConfigStore } from "./ports.ts"

export const defaultFeatures: AiFeatureFlags = {
  assistant: false,
  semantic_search: false,
  summaries: false,
  doc_upkeep: false,
  editor: false,
  chat: false,
  board: false,
  calendar: false,
}

/** Days an AI conversation is kept after its last activity, unless the workspace changes it. */
export const DEFAULT_CONVERSATION_RETENTION_DAYS = 90

export const defaultAiSettings: AiSettings = {
  enabled: false,
  defaultProviderId: null,
  embeddingProviderId: null,
  allowedRoles: ["owner", "admin", "member"],
  monthlyTokenBudget: null,
  features: defaultFeatures,
  conversationRetentionDays: DEFAULT_CONVERSATION_RETENTION_DAYS,
}

/** Reads the singleton; a workspace that never saved AI settings gets `defaultAiSettings`. */
export const readAiSettings = Effect.gen(function* () {
  const store = yield* AiConfigStore
  const row = yield* store.findSettings
  if (row === undefined) return defaultAiSettings
  return {
    enabled: row.enabled,
    defaultProviderId: row.defaultProviderId,
    embeddingProviderId: row.embeddingProviderId,
    allowedRoles: [...row.allowedRoles],
    monthlyTokenBudget: row.monthlyTokenBudget,
    conversationRetentionDays: row.conversationRetentionDays,
    features: { ...defaultFeatures, ...row.features },
  } satisfies AiSettings
})

/** Upserts the singleton. Callers check the capability and validate the provider references. */
export const writeAiSettings = (input: AiSettingsInput) =>
  Effect.gen(function* () {
    const store = yield* AiConfigStore
    yield* store.saveSettings(input)
  })
