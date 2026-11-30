import { describe, expect, test } from "bun:test"
import { CompletionContext } from "@codemirror/autocomplete"
import { EditorState } from "@codemirror/state"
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

describe("wikilink completion", () => {
  test("lists the picker's search hits and writes the link with its id", async () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData(searchKeys.quick("Pla"), [
      { type: "doc", entityId: DOC_ID, title: "Plan" },
      { type: "file", entityId: "f", title: "plan.pdf" },
    ])
    const source = wikilinkCompletion({
      queryClient,
      docId: "d" as DocId,
      docTitle: () => "Here",
      currentDoc: () => ({ type: "doc", content: [] }),
    })
    const state = EditorState.create({ doc: "Read [[Pla" })
    const result = await source(new CompletionContext(state, state.doc.length, true))
    expect(result?.options.map((option) => option.label)).toEqual(["Plan"])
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
