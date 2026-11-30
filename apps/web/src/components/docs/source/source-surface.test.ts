import "../../../../test/dom.ts"
import { afterEach, describe, expect, test } from "bun:test"
import { EditorState } from "@codemirror/state"
import { EditorView } from "@codemirror/view"
import { fromSource } from "@audit/editor/source"
import { jsonToYdoc } from "@audit/editor/ydoc"
import { toMarkdown } from "../../editor/markdown-clipboard.ts"
import { sourceSurface } from "./source-surface.ts"

const DOC_ID = "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b"
const TEXT = `# Plan ^h1\n\nSee [[Plan]]<!--audit:doc:${DOC_ID}--> and **bold** text ^p1\n`

const views: EditorView[] = []
afterEach(() => {
  for (const view of views.splice(0)) view.destroy()
})

const open = (text = TEXT) => {
  const view = new EditorView({ state: EditorState.create({ doc: text }), parent: document.body })
  views.push(view)
  return view
}

describe("source mode as the header's surface", () => {
  test("Copy as Markdown gets portable Markdown of the text as it reads now", () => {
    const view = open()
    const ydoc = jsonToYdoc(fromSource("Old\n").toJSON())
    const surface = sourceSurface(view, ydoc)
    // Unsaved: typed, not yet written to the doc.
    view.dispatch({ changes: { from: view.state.doc.length, insert: "\nMore\n" } })
    const copied = toMarkdown(surface.doc())
    expect(copied).toBe("# Plan\n\nSee [[Plan]] and **bold** text\n\nMore\n")
    expect(copied).not.toContain("audit:")
  })

  test("text the server would refuse falls back to the shared doc", () => {
    // Longer than a stored doc may be.
    const view = open(`${"word ".repeat(250_000)}\n`)
    const surface = sourceSurface(view, jsonToYdoc(fromSource("Saved text\n").toJSON()))
    expect(toMarkdown(surface.doc())).toBe("Saved text\n")
  })

  test("AI actions read the selection without syntax or ids, and insert into the Markdown", () => {
    const view = open()
    const surface = sourceSurface(view, jsonToYdoc(fromSource(TEXT).toJSON()))
    const from = TEXT.indexOf("See")
    const to = TEXT.indexOf(" ^p1")
    view.dispatch({ selection: { anchor: from, head: to } })
    const picked = surface.selection()
    expect(picked).toEqual({ from, to, text: "See Plan and bold text" })
    surface.replace(picked, "Rewritten")
    expect(view.state.doc.toString()).toBe("# Plan ^h1\n\nRewritten ^p1\n")
  })
})
