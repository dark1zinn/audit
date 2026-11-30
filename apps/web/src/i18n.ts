import { i18n, type Messages } from "@lingui/core"
import { DEFAULT_LOCALE, detectLocale, isLocale, type Locale } from "@audit/i18n"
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

/** Where the last applied locale is remembered, so the next visit starts in it. */
export const LOCALE_STORAGE_KEY = "audit.locale"

/** Remembers the locale the app applied, for the next first paint. */
export const rememberLocale = (locale: Locale): void => {
  try {
    localStorage.setItem(LOCALE_STORAGE_KEY, locale)
  } catch {
    // Storage can be unavailable (private mode, quota); the next visit then detects again.
  }
}

/** The locale remembered from the last visit, if any. */
export const rememberedLocale = (): Locale | null => {
  try {
    const stored = localStorage.getItem(LOCALE_STORAGE_KEY)
    return isLocale(stored) ? stored : null
  } catch {
    return null
  }
}

/**
 * Activates the locale the first paint should use before the app mounts: the one applied last
 * time (it follows the person's profile), else the browser's. Without it, a Spanish or Portuguese
 * reader would see English until their catalog loaded, then the page would switch language.
 */
export const activateInitialLocale = async (): Promise<Locale> => {
  const locale = detectLocale({
    profile: rememberedLocale(),
    navigatorLanguages: navigator.languages,
    workspaceDefault: null,
  })
  try {
    await loadCatalog(locale)
  } catch {
    return DEFAULT_LOCALE
  }
  if (hasCatalog(locale)) i18n.activate(locale)
  return locale
}
