import "../../../test/dom.ts"
import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { DocProperties } from "@audit/domain/docs/schema"
// Loaded after dom.ts registers the Lingui macro mock; static imports evaluate too early.
const { emptyValue, parseList } = await import("./typed-properties.tsx")

describe("typed property editing", () => {
  test("a new property starts with a valid empty value of its type", () => {
    const fresh = Object.fromEntries(
      (["text", "number", "date", "checkbox", "list"] as const).map((type) => [
        type,
        emptyValue(type, "2026-11-29"),
      ]),
    )
    expect(Schema.is(DocProperties)(fresh)).toBe(true)
    expect(emptyValue("link", "2026-11-29")).toBeNull()
  })

  test("lists are comma separated, trimmed, without empty items", () => {
    expect(parseList(" spec, design ,, ")).toEqual(["spec", "design"])
    expect(parseList("")).toEqual([])
  })
})
