import "../../../../test/dom.ts"
import { describe, expect, test } from "bun:test"
import { CompletionContext } from "@codemirror/autocomplete"
import { EditorState } from "@codemirror/state"
import { EditorView } from "@codemirror/view"
import { QueryClient } from "@tanstack/react-query"
import type { DocId } from "@audit/domain/ids"
import { fromSource } from "@audit/editor/source"
import { searchKeys } from "../../../lib/search.ts"
import { keepIdsAttached, wikilinkCompletion, wikilinkSource } from "./source-extensions.ts"

const DOC_ID = "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b"

const typeAt = (text: string, at: number, insert: string) =>
  EditorState.create({ doc: text, extensions: [keepIdsAttached] })
    .update({
      changes: { from: at, insert },
      userEvent: "input.type",
    })
    .state.doc.toString()

describe("keepIdsAttached", () => {
  const link = `See [[Plan]]<!--audit:doc:${DOC_ID}--> now ^p1`

  test("text typed right after a link goes after its hidden ids", () => {
    const at = link.indexOf("<!--")
    const typed = typeAt(link, at, "!")
    expect(typed).toBe(`See [[Plan]]<!--audit:doc:${DOC_ID}-->! now ^p1`)
    // The link keeps its target.
    const paragraph = fromSource(typed).child(0)
    expect(paragraph.child(1).attrs.targetId).toBe(DOC_ID)
  })

  test("text typed after a block id goes before it; a new line goes after it", () => {
    expect(typeAt(link, link.length, ".")).toBe(`See [[Plan]]<!--audit:doc:${DOC_ID}--> now. ^p1`)
    expect(typeAt(link, link.length, "\n")).toBe(`${link}\n`)
  })
})

const HERE = "0b2e9a4c-1d3f-4a5b-8c6d-7e8f9a0b1c2d"
/** The doc being edited, as its source-mode text has it. */
const CURRENT = fromSource("# Plan ^h1\n\nPlain words ^b1\n\n## Plot twist ^h2\n").toJSON()

const completion = () => {
  // The seeded reads stand in for the server; fresh, so nothing is fetched.
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
  queryClient.setQueryData(searchKeys.quick("Pla"), [
    { type: "doc", entityId: DOC_ID, title: "Plan" },
    { type: "file", entityId: "f", title: "plan.pdf" },
  ])
  queryClient.setQueryData(searchKeys.docs("Pla"), [
    { docId: HERE, title: "Roadmap", text: "Placeholder", match: "alias" },
  ])
  queryClient.setQueryData(searchKeys.results({ q: "gen", types: "channel", limit: 10 }), {
    hits: [{ type: "channel", entityId: "c1", title: "general" }],
  })
  return wikilinkCompletion({
    queryClient,
    docId: HERE as DocId,
    docTitle: () => "Here",
    currentDoc: () => CURRENT,
  })
}

/** The options offered after `typed`, and the text after picking the first one. */
const complete = async (typed: string) => {
  const view = new EditorView({ state: EditorState.create({ doc: typed }), parent: document.body })
  try {
    const result = await completion()(new CompletionContext(view.state, typed.length, true))
    const first = result?.options[0]
    if (first !== undefined && typeof first.apply === "function") {
      first.apply(view, first, result?.from ?? 0, typed.length)
    }
    return {
      labels: result?.options.map((option) => option.label),
      text: view.state.doc.toString(),
    }
  } finally {
    view.destroy()
  }
}

describe("wikilink completion", () => {
  test("lists the picker's search and alias hits and writes the link with its id", async () => {
    const { labels, text } = await complete("Read [[Pla")
    expect(labels).toEqual(["Plan", "Placeholder (Roadmap)"])
    expect(text).toBe(`Read [[Plan]]<!--audit:doc:${DOC_ID}-->`)
  })

  test("[[~ lists channels", async () => {
    const { labels, text } = await complete("[[~gen")
    expect(labels).toEqual(["general"])
    expect(text).toBe("[[~general]]<!--audit:channel:c1-->")
  })

  test("[[# and [[#^ list the doc's own headings and blocks, from its text", async () => {
    const headings = await complete("See [[#Pl")
    expect(headings.labels).toEqual(["Plan", "Plot twist"])
    expect(headings.text).toBe(`See [[Here#Plan]]<!--audit:doc:${HERE}#h1-->`)
    const blocks = await complete("See [[#^")
    expect(blocks.labels).toEqual(["Plain words"])
    expect(blocks.text).toBe(`See [[Here#^b1]]<!--audit:doc:${HERE}#%5Eb1-->`)
  })

  test("a link's lossless form", () => {
    expect(
      wikilinkSource({
        targetType: "doc",
        targetId: DOC_ID,
        anchor: null,
        alias: null,
        title: "Plan",
      }),
    ).toBe(`[[Plan]]<!--audit:doc:${DOC_ID}-->`)
  })
})
