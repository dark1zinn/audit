import "../../test/dom.ts"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { useLingui } from "@lingui/react"
import { cleanup, waitFor } from "@testing-library/react"
import { Schema } from "effect"
import { Me } from "@audit/domain/identity/schema"
import type { UserId } from "@audit/domain/ids"
import { serveApi } from "../../test/api.ts"
import { renderWithProviders } from "../../test/render.tsx"
import { keys } from "../lib/queries.ts"
import { LOCALE_STORAGE_KEY } from "../i18n.ts"
// Loaded after dom.ts registers the Lingui macro mock; static imports evaluate too early.
const { AppProviders } = await import("./providers.tsx")

const me = (locale: Me["locale"], defaultLocale: Me["workspace"]["defaultLocale"]): Me => ({
  userId: "00000000-0000-4000-8000-000000000001" as UserId,
  email: "ana@example.com",
  displayName: "Ana",
  title: null,
  role: "member",
  timezone: "UTC",
  locale,
  twoFactorEnabled: false,
  twoFactorRequired: false,
  workspace: {
    name: "Acme",
    defaultLocale,
    defaultTheme: "light",
    accentColor: "blue",
    membersCanInvite: true,
    editorSourceMode: false,
  },
  editor: { sourceMode: false, vimKeys: false },
})

/** Shows the locale the Lingui provider hands to the app. */
function ActiveLocale() {
  const { i18n } = useLingui()
  return <output aria-label="locale">{i18n.locale}</output>
}

const setBrowserLanguages = (languages: ReadonlyArray<string>) =>
  Object.defineProperty(navigator, "languages", { value: languages, configurable: true })

/** Renders the app providers with the session already known (`null`: signed out). */
const renderSignedIn = (session: Me | null) =>
  renderWithProviders(
    <AppProviders>
      <ActiveLocale />
    </AppProviders>,
    { seed: (queryClient) => queryClient.setQueryData(keys.session, session) },
  )

/** The language the document declares and the catalog the app renders with. */
const language = () => ({
  lang: document.documentElement.lang,
  active: document.querySelector('output[aria-label="locale"]')?.textContent,
})

beforeEach(() => serveApi(() => undefined))
afterEach(() => {
  cleanup()
  Reflect.deleteProperty(navigator, "languages")
  localStorage.removeItem(LOCALE_STORAGE_KEY)
})

describe("app language", () => {
  test("the saved profile language wins over the browser and the workspace", async () => {
    setBrowserLanguages(["pt-BR"])
    await renderSignedIn(me("es", "en"))
    await waitFor(() => expect(language()).toEqual({ lang: "es", active: "es" }))
  })

  test("without a saved language, the first supported browser language is used", async () => {
    setBrowserLanguages(["fr-FR", "pt-PT", "es"])
    await renderSignedIn(me(null, "es"))
    await waitFor(() => expect(language()).toEqual({ lang: "pt-BR", active: "pt-BR" }))
  })

  test("the workspace default applies when no browser language is supported", async () => {
    setBrowserLanguages(["fr-FR", "de"])
    await renderSignedIn(me(null, "es"))
    await waitFor(() => expect(language()).toEqual({ lang: "es", active: "es" }))
  })

  test("signed out, the browser language is used, else English", async () => {
    setBrowserLanguages(["es-MX"])
    await renderSignedIn(null)
    await waitFor(() => expect(language()).toEqual({ lang: "es", active: "es" }))
    cleanup()
    setBrowserLanguages(["fr-FR"])
    await renderSignedIn(null)
    await waitFor(() => expect(language()).toEqual({ lang: "en", active: "en" }))
  })

  test("the language switches once the session arrives with a saved preference", async () => {
    const reply = Promise.withResolvers<Response>()
    serveApi(({ url }) => (url.pathname === "/api/me" ? reply.promise : undefined))
    setBrowserLanguages(["es"])
    await renderWithProviders(
      <AppProviders>
        <ActiveLocale />
      </AppProviders>,
    )
    await waitFor(() => expect(language()).toEqual({ lang: "es", active: "es" }))
    reply.resolve(Response.json(Schema.encodeSync(Me)(me("pt-BR", "en"))))
    await waitFor(() => expect(language()).toEqual({ lang: "pt-BR", active: "pt-BR" }))
  })

  test("while the session loads, the language used last time stays on screen", async () => {
    const reply = Promise.withResolvers<Response>()
    serveApi(({ url }) => (url.pathname === "/api/me" ? reply.promise : undefined))
    localStorage.setItem(LOCALE_STORAGE_KEY, "pt-BR")
    setBrowserLanguages(["es"])
    await renderWithProviders(
      <AppProviders>
        <ActiveLocale />
      </AppProviders>,
    )
    await waitFor(() => expect(language()).toEqual({ lang: "pt-BR", active: "pt-BR" }))
    reply.resolve(Response.json(Schema.encodeSync(Me)(me("pt-BR", "en"))))
    await waitFor(() => expect(language()).toEqual({ lang: "pt-BR", active: "pt-BR" }))
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe("pt-BR")
  })
})
