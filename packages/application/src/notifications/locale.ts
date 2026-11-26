import { Locale } from "@audit/domain/identity/schema"
import type { UserId } from "@audit/domain/ids"
import { Effect, Schema } from "effect"
import { NotificationStore } from "./ports.ts"

/** Workspace default locale; English when the workspace row or setting is missing. */
export const workspaceLocale = Effect.gen(function* () {
  const store = yield* NotificationStore
  const settings = yield* store.findWorkspaceSettings()
  const raw = typeof settings === "object" && settings !== null ? settings : {}
  const defaultLocale = "defaultLocale" in raw ? raw.defaultLocale : undefined
  return Schema.is(Locale)(defaultLocale) ? defaultLocale : ("en" as const)
})

/** Profile locale, then the workspace default, then English. */
export const recipientLocale = (userId: UserId) =>
  Effect.gen(function* () {
    const store = yield* NotificationStore
    const locale = yield* store.findProfileLocale(userId)
    if (locale !== undefined && Schema.is(Locale)(locale)) return locale
    return yield* workspaceLocale
  })
