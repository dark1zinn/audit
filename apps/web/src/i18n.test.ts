import { describe, expect, test } from "bun:test"
import { messages as es } from "@audit/i18n/locales/es"
import { hasCatalog, i18n, loadCatalog } from "./i18n.ts"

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
