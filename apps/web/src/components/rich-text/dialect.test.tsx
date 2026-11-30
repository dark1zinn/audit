import "../../../test/dom.ts"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Editor, type JSONContent } from "@tiptap/core"
import { cleanup } from "@testing-library/react"
import { markdownToJson } from "@audit/editor/markdown"
import { sanitizeRichDoc } from "@audit/editor/sanitize"
import { serveApi } from "../../../test/api.ts"
import { typeInto } from "../../../test/editor.ts"
import { renderWithProviders } from "../../../test/render.tsx"

// Dynamic: the Lingui macro mock in test/dom.ts must be installed before the import graph loads.
const { RichText } = await import("./rich-text.tsx")
const { baseExtensions } = await import("../docs/editor-extensions.ts")

/** One of every dialect row O1 imports that has no interactive view yet. */
const MARKDOWN = [
  "A ==highlighted== claim[^1] about [[Roadmap|the roadmap]] and #area/sub-tag.",
  "",
  "> [!warning]+ Check first",
  "> Open callout body.",
  "",
  "> [!tip]- Hidden tip",
  "> Folded body.",
  "",
  "- [ ] parent",
  "  - [x] child",
  "",
  "![[Runbook]]",
  "",
  "[^1]: The footnote text.",
].join("\n")

const editors: Editor[] = []
beforeEach(() => serveApi(() => undefined))
afterEach(() => {
  cleanup()
  for (const editor of editors.splice(0)) {
    editor.view.dom.parentElement?.remove()
    editor.destroy()
  }
})

/** The same rendering checks for the read-only renderer and the editor. */
const expectDialect = (root: Element) => {
  expect(root.querySelector("mark")?.textContent).toBe("highlighted")
  expect(root.querySelector("sup[data-footnote-ref]")?.getAttribute("data-id")).toBe("1")
  expect(root.querySelector("section[data-footnotes] [data-footnote]")?.textContent).toBe(
    "The footnote text.",
  )
  expect(root.querySelector("[data-wikilink]")?.textContent).toBe("the roadmap")
  expect(root.querySelector("[data-wikilink]")?.hasAttribute("targetid")).toBe(false)
  expect(root.querySelector('[data-tag][data-path="area/sub-tag"]')?.textContent).toBe(
    "#area/sub-tag",
  )
  const open = root.querySelector('aside[data-callout][data-type="warning"]')
  expect(open?.getAttribute("data-title")).toBe("Check first")
  expect(open?.hasAttribute("data-foldable")).toBe(true)
  expect(open?.hasAttribute("data-folded")).toBe(false)
  const folded = root.querySelector('aside[data-callout][data-type="tip"]')
  expect(folded?.hasAttribute("data-folded")).toBe(true)
  expect(root.querySelector('ul[data-type="taskList"] ul[data-type="taskList"] li')).not.toBeNull()
  expect(root.querySelector("[data-embed]")?.textContent).toBe("Runbook")
  // Nothing is left as raw syntax.
  for (const raw of ["==", "[[", "[^", "[!", "![["]) expect(root.textContent).not.toContain(raw)
}

describe("the dialect O1 imports renders on every surface", () => {
  const doc = sanitizeRichDoc(markdownToJson(MARKDOWN), "doc")

  test("in the read-only renderer", async () => {
    const view = await renderWithProviders(<RichText doc={doc} />)
    expectDialect(view.container.querySelector(".rich-text") ?? document.body)
  })

  test("in the editor", () => {
    const element = document.createElement("div")
    document.body.append(element)
    const editor = new Editor({ element, extensions: baseExtensions, content: doc as JSONContent })
    editors.push(editor)
    expectDialect(editor.view.dom)
  })

  test("typing ==text== highlights it", async () => {
    const element = document.createElement("div")
    document.body.append(element)
    const editor = new Editor({ element, extensions: baseExtensions })
    editors.push(editor)
    await typeInto(editor, "==hi== ")
    expect(editor.view.dom.querySelector("mark")?.textContent).toBe("hi")
  })
})
