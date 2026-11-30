import "../test/dom.ts"
import { afterEach, describe, expect, test } from "bun:test"
import { messages as es } from "@audit/i18n/locales/es"
import { messages as ptBR } from "@audit/i18n/locales/pt-BR"
import {
  activateInitialLocale,
  hasCatalog,
  i18n,
  loadCatalog,
  LOCALE_STORAGE_KEY,
  rememberLocale,
} from "./i18n.ts"

describe("web catalogs", () => {
  test("only English is loaded up front; another language loads on demand", async () => {
    expect(hasCatalog("en")).toBe(true)
    expect(hasCatalog("es")).toBe(false)
    await loadCatalog("es")
    expect(hasCatalog("es")).toBe(true)
    i18n.activate("es")
    expect(i18n.messages).toEqual(es)
    i18n.activate("en")
  })
})

describe("first paint", () => {
  afterEach(() => {
    localStorage.removeItem(LOCALE_STORAGE_KEY)
    i18n.activate("en")
  })

  test("the locale applied last time is loaded and active before the app mounts", async () => {
    rememberLocale("pt-BR")
    expect(await activateInitialLocale()).toBe("pt-BR")
    expect(i18n.locale).toBe("pt-BR")
    expect(i18n.messages).toEqual(ptBR)
  })

  test("without a remembered locale the browser's language decides", async () => {
    const languages = Object.getOwnPropertyDescriptor(navigator, "languages")
    Object.defineProperty(navigator, "languages", { value: ["es-MX", "en"], configurable: true })
    try {
      expect(await activateInitialLocale()).toBe("es")
      expect(i18n.locale).toBe("es")
    } finally {
      if (languages === undefined) Reflect.deleteProperty(navigator, "languages")
      else Object.defineProperty(navigator, "languages", languages)
    }
  })
})
