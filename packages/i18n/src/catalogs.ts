import { type I18n, i18n as globalI18n } from "@lingui/core"
import { messages as en } from "./locales/en/messages.ts"
import { messages as es } from "./locales/es/messages.ts"
import { messages as ptBR } from "./locales/pt-BR/messages.ts"
import type { Locale } from "./locale.ts"

/**
 * Compiled Lingui catalogs, keyed by locale, for the server and tests. The web app does not import
 * this module: it loads only the default catalog up front and the others on demand.
 */
export const catalogs: Record<Locale, typeof en> = { en, "pt-BR": ptBR, es }

/** Loads every catalog and activates `locale` on Lingui's global instance. */
export const createI18n = (locale: Locale): I18n => {
  globalI18n.load(catalogs)
  globalI18n.activate(locale)
  return globalI18n
}
