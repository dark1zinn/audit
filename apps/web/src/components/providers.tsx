import { I18nProvider } from "@lingui/react"
import { useQuery } from "@tanstack/react-query"
import { detectLocale } from "@audit/i18n"
import { Toaster } from "@audit/ui/components/ui/sonner.tsx"
import { ThemeProvider } from "@audit/ui/theme.tsx"
import { useEffect, useLayoutEffect, useState, type ReactNode } from "react"
import { hasCatalog, i18n, loadCatalog, rememberedLocale, rememberLocale } from "../i18n.ts"
import { sessionQuery } from "../lib/queries.ts"

const PSEUDO_LOCALE = "pseudo"
const PSEUDO_STORAGE_KEY = "audit.pseudo"

/**
 * Dev-only pseudo-locale switch: `?pseudo=1` turns it on and `?pseudo=0` turns it off; the choice
 * persists in localStorage. The catalog loads on demand, so production never fetches it.
 */
function usePseudoLocale(): boolean {
  const [enabled, setEnabled] = useState(false)

  useEffect(() => {
    if (!import.meta.env.DEV) return
    const param = new URLSearchParams(window.location.search).get("pseudo")
    if (param === "1") localStorage.setItem(PSEUDO_STORAGE_KEY, "1")
    if (param === "0") localStorage.removeItem(PSEUDO_STORAGE_KEY)
    if (localStorage.getItem(PSEUDO_STORAGE_KEY) !== "1") return
    void import("@audit/i18n/pseudo").then(({ messages }) => {
      i18n.load(PSEUDO_LOCALE, messages)
      setEnabled(true)
    })
  }, [])

  return enabled
}

/** Applies workspace theme/accent/locale once the session is known; defaults until then. */
export function AppProviders({ children }: { readonly children: ReactNode }) {
  const session = useQuery(sessionQuery)
  const me = session.data ?? null
  const pseudo = usePseudoLocale()

  const locale = detectLocale({
    // Until the session answers, keep the locale the first paint used (see `activateInitialLocale`).
    profile: me?.locale ?? (session.isPending ? rememberedLocale() : null),
    navigatorLanguages: navigator.languages,
    workspaceDefault: me?.workspace.defaultLocale ?? null,
  })

  // The current language stays on screen until the next catalog arrives, so nothing flashes blank.
  useLayoutEffect(() => {
    let current = true
    const apply = () => {
      if (!current) return
      i18n.activate(pseudo ? PSEUDO_LOCALE : locale)
      document.documentElement.lang = locale
      rememberLocale(locale)
    }
    if (hasCatalog(locale)) apply()
    else void loadCatalog(locale).then(apply)
    return () => {
      current = false
    }
  }, [locale, pseudo])

  return (
    <ThemeProvider
      defaultTheme={me?.workspace.defaultTheme ?? "system"}
      accentColor={me?.workspace.accentColor}
    >
      <I18nProvider i18n={i18n}>
        {children}
        <Toaster />
      </I18nProvider>
    </ThemeProvider>
  )
}
