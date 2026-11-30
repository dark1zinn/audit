import "../../../test/dom.ts"
import { describe, expect, test } from "bun:test"
import { Editor, type JSONContent } from "@tiptap/core"
import StarterKit from "@tiptap/starter-kit"
import type { EntityId } from "@audit/domain/ids"
import { BlockId, Mention, Wikilink } from "@audit/editor/extensions"
import {
  MentionPicker,
  WikilinkPicker,
  type PickerExtension,
  type PickerTrigger,
} from "./mention-picker.ts"
import { typeInto } from "../../../test/editor.ts"
import { parseWikilinkQuery, WikilinkInput } from "./wikilink-query.ts"

const docId = "00000000-0000-4000-8000-000000000003" as EntityId

/** An editor with one picker extension; `triggers` records every trigger report, `null` included. */
const makeEditor = <Item,>(extension: PickerExtension<Item>) => {
  const triggers: Array<PickerTrigger<Item> | null> = []
  const editor = new Editor({
    element: document.createElement("div"),
    extensions: [
      StarterKit,
      Mention,
      Wikilink,
      BlockId.configure({ updateDocument: false }),
      WikilinkInput,
      extension.configure({
        onTrigger: (trigger) => triggers.push(trigger),
        onKeyDown: () => false,
      }),
    ],
    content: "<p></p>",
  })
  const open = () => triggers.filter((entry): entry is PickerTrigger<Item> => entry !== null).at(-1)
  return { editor, triggers, open }
}

const nodesOf = (json: JSONContent, type: string) => {
  const found: Array<JSONContent> = []
  const walk = (node: JSONContent) => {
    if (node.type === type) found.push(node)
    node.content?.forEach(walk)
  }
  walk(json)
  return found
}

describe("WikilinkPicker", () => {
  test("typing [[Rel reports the query Rel", () => {
    const { editor, open } = makeEditor(WikilinkPicker)
    editor.commands.insertContent("[[Rel")
    expect(open()?.query).toBe("Rel")
    editor.destroy()
  })

  test("a query may contain spaces", () => {
    const { editor, open } = makeEditor(WikilinkPicker)
    editor.commands.insertContent("[[Road map")
    expect(open()?.query).toBe("Road map")
    editor.destroy()
  })

  test("typing ]] after the query closes the picker", () => {
    const { editor, open, triggers } = makeEditor(WikilinkPicker)
    editor.commands.insertContent("[[Rel")
    expect(open()?.query).toBe("Rel")
    editor.commands.insertContent("]]")
    expect(triggers.at(-1)).toBeNull()
    editor.destroy()
  })

  test("inserting an item writes a wikilink node over the typed [[ text", () => {
    const { editor, open } = makeEditor(WikilinkPicker)
    editor.commands.insertContent("See [[Rel")
    open()?.insert({
      targetType: "doc",
      targetId: docId,
      title: "Roadmap",
      anchor: "h1",
      alias: "the plan",
    })
    expect(nodesOf(editor.getJSON(), "wikilink")).toEqual([
      {
        type: "wikilink",
        attrs: {
          targetType: "doc",
          targetId: docId,
          title: "Roadmap",
          anchor: "h1",
          alias: "the plan",
        },
      },
    ])
    expect(nodesOf(editor.getJSON(), "mention")).toEqual([])
    expect(editor.getText()).not.toContain("[[")
    editor.destroy()
  })

  test("[[ right after ! is left to the embed picker", () => {
    const { editor, triggers } = makeEditor(WikilinkPicker)
    editor.commands.insertContent("![[Rel")
    expect(triggers.filter((entry) => entry !== null)).toEqual([])
    editor.destroy()
  })

  test("typing [[#Heading]] links the current doc's heading by id", async () => {
    const { editor } = makeEditor(WikilinkPicker)
    editor.commands.setContent({
      type: "doc",
      content: [
        {
          type: "heading",
          attrs: { level: 2, id: "goals1" },
          content: [{ type: "text", text: "Goals" }],
        },
        { type: "paragraph" },
      ],
    })
    editor.commands.setTextSelection(editor.state.doc.content.size - 1)
    await typeInto(editor, "See [[#goals]] and [[#Missing]]")
    expect(nodesOf(editor.getJSON(), "wikilink").map((node) => node.attrs)).toEqual([
      { targetType: "doc", targetId: null, title: "", anchor: "goals1", alias: null },
      { targetType: "doc", targetId: null, title: "", anchor: "Missing", alias: null },
    ])
    editor.destroy()
  })

  test("a single @ does not open the wikilink picker", () => {
    const { editor, triggers } = makeEditor(WikilinkPicker)
    editor.commands.insertContent("@Rel")
    expect(triggers).toEqual([])
    editor.destroy()
  })

  test("typing a whole [[Title#Heading|alias]] makes an unresolved wikilink", async () => {
    const { editor } = makeEditor(WikilinkPicker)
    await typeInto(editor, "See [[Not yet written#Goals|goals]]")
    expect(nodesOf(editor.getJSON(), "wikilink")).toEqual([
      {
        type: "wikilink",
        attrs: {
          targetType: "doc",
          targetId: null,
          title: "Not yet written",
          anchor: "Goals",
          alias: "goals",
        },
      },
    ])
    editor.destroy()
  })
})

describe("parseWikilinkQuery", () => {
  test("reads docs, people, headings, blocks, the current doc's blocks and aliases", () => {
    expect(parseWikilinkQuery("Road map")).toEqual({
      kind: "search",
      text: "Road map",
      alias: null,
    })
    expect(parseWikilinkQuery("@Ro|Rosa")).toEqual({ kind: "people", text: "Ro", alias: "Rosa" })
    expect(parseWikilinkQuery("Roadmap#Go")).toEqual({
      kind: "anchor",
      doc: "Roadmap",
      block: false,
      text: "Go",
      alias: null,
    })
    expect(parseWikilinkQuery("Roadmap#^ab")).toEqual({
      kind: "anchor",
      doc: "Roadmap",
      block: true,
      text: "ab",
      alias: null,
    })
    expect(parseWikilinkQuery("#^ab")).toEqual({
      kind: "anchor",
      doc: "",
      block: true,
      text: "ab",
      alias: null,
    })
    expect(parseWikilinkQuery("#Go")).toEqual({
      kind: "anchor",
      doc: "",
      block: false,
      text: "Go",
      alias: null,
    })
    expect(parseWikilinkQuery("~gen|team")).toEqual({ kind: "channel", text: "gen", alias: "team" })
  })
})

describe("MentionPicker", () => {
  test("@ still opens the mention picker with the typed query", () => {
    const { editor, open } = makeEditor(MentionPicker)
    editor.commands.insertContent("hi @Ro")
    expect(open()?.query).toBe("Ro")
    editor.destroy()
  })

  test("[[ does not open the mention picker", () => {
    const { editor, triggers } = makeEditor(MentionPicker)
    editor.commands.insertContent("[[Rel")
    expect(triggers).toEqual([])
    editor.destroy()
  })
})
