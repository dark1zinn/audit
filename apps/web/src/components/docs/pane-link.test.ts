import "../../../test/dom.ts"
import { describe, expect, test } from "bun:test"
import type { DocId } from "@audit/domain/ids"
import { paneLinkTarget } from "./pane-link.ts"

const BASE = "http://localhost/docs/00000000-0000-4000-8000-000000000001"
const DOC = "00000000-0000-4000-8000-000000000002" as DocId

/** A link with `href` wrapping a span, as chips and link marks render; returns the inner span. */
const linkChild = (href: string) => {
  const anchor = document.createElement("a")
  anchor.setAttribute("href", href)
  const span = document.createElement("span")
  anchor.append(span)
  return span
}

describe("pane link target", () => {
  test("a doc link of the same scope names its doc, from anywhere inside the link", () => {
    expect(paneLinkTarget(linkChild(`/docs/${DOC}`), BASE, null)).toBe(DOC)
    expect(paneLinkTarget(linkChild(`/p/OPS/docs/${DOC}`), BASE, "OPS")).toBe(DOC)
  })

  test("docs of another scope, other routes and other origins keep their default", () => {
    expect(paneLinkTarget(linkChild(`/p/OPS/docs/${DOC}`), BASE, null)).toBeNull()
    expect(paneLinkTarget(linkChild(`/docs/${DOC}`), BASE, "OPS")).toBeNull()
    expect(paneLinkTarget(linkChild("/p/OPS/t/7"), BASE, "OPS")).toBeNull()
    expect(paneLinkTarget(linkChild(`https://example.com/docs/${DOC}`), BASE, null)).toBeNull()
    expect(paneLinkTarget(document.createElement("span"), BASE, null)).toBeNull()
  })
})
