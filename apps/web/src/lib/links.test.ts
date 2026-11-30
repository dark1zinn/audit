import { describe, expect, test } from "bun:test"
import { isSafeHref } from "@audit/editor/sanitize"
import { linkTarget } from "./links.ts"

const base = "https://audit.example.com/p/ENG/docs/1"

describe("rich text link targets", () => {
  test("app routes, relative or on this origin, stay in the app", () => {
    expect(linkTarget("/p/ENG/t/3?tab=activity#c1", base)).toEqual({
      kind: "app",
      path: "/p/ENG/t/3?tab=activity#c1",
    })
    expect(linkTarget("https://audit.example.com/calendar", base)).toEqual({
      kind: "app",
      path: "/calendar",
    })
  })

  test("server resources on this origin and other sites open in a new tab", () => {
    expect(linkTarget("/files/00000000-0000-4000-8000-000000000001", base)).toEqual({
      kind: "external",
      href: "https://audit.example.com/files/00000000-0000-4000-8000-000000000001",
      newTab: true,
    })
    expect(linkTarget("https://example.org/a", base)).toEqual({
      kind: "external",
      href: "https://example.org/a",
      newTab: true,
    })
    expect(linkTarget("mailto:ops@example.org", base)).toEqual({
      kind: "external",
      href: "mailto:ops@example.org",
      newTab: false,
    })
  })

  test("an empty destination is not a link", () => {
    expect(linkTarget("", base)).toBeNull()
  })

  test("in-page anchors scroll", () => {
    expect(linkTarget("#risks", base)).toEqual({ kind: "anchor", href: "#risks" })
  })

  test("destinations the server would drop are not links", () => {
    for (const href of [
      "javascript:alert(1)",
      " java\tscript:alert(1)",
      "data:text/html,x",
      "//evil.example/x",
      "/\\evil.example/x",
      `https://example.org/${"a".repeat(2048)}`,
    ]) {
      expect(isSafeHref(href)).toBe(false)
      expect(linkTarget(href, base)).toBeNull()
    }
  })
})
