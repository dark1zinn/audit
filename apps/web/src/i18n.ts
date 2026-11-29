import { i18n, type Messages } from "@lingui/core"
import { DEFAULT_LOCALE, type Locale } from "@audit/i18n"
import { messages as defaultMessages } from "@audit/i18n/locales/en"

/**
 * The single Lingui instance for the SPA; `AppProviders` activates the resolved locale. It is
 * Lingui's global instance because `t` from `@lingui/core/macro` (route crumbs, non-component code)
 * always binds to it.
 *
 * Only the default catalog ships in the app shell; the others load on first use, which keeps the
 * shell inside its size budget (`bun run check:bundle`).
 */
i18n.load(DEFAULT_LOCALE, defaultMessages)
i18n.activate(DEFAULT_LOCALE)
export { i18n }

const loaders: Partial<Record<Locale, () => Promise<{ readonly messages: Messages }>>> = {
  es: () => import("@audit/i18n/locales/es"),
  "pt-BR": () => import("@audit/i18n/locales/pt-BR"),
}

const loaded = new Set<Locale>([DEFAULT_LOCALE])

/** Whether `locale`'s catalog is loaded, so it can be activated without waiting. */
export const hasCatalog = (locale: Locale): boolean => loaded.has(locale)

/** Loads `locale`'s catalog into the instance (once). */
export const loadCatalog = async (locale: Locale): Promise<void> => {
  const load = loaders[locale]
  if (load === undefined || loaded.has(locale)) return
  const { messages } = await load()
  i18n.load(locale, messages)
  loaded.add(locale)
}
