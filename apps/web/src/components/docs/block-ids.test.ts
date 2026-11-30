import "../../../test/dom.ts"
import { describe, expect, test } from "bun:test"
import { Editor, type JSONContent } from "@tiptap/core"
import { Collaboration } from "@tiptap/extension-collaboration"
import * as Y from "yjs"
import type { JsonNode } from "@audit/editor/json"
import { jsonToYdoc, ydocToJson } from "@audit/editor/ydoc"

// Dynamic: the Lingui macro mock in test/dom.ts must be installed before the import graph loads.
const { baseExtensions } = await import("./editor-extensions.ts")

/** A doc editor bound to `ydoc` like the live editor (without a caret provider). */
const docEditor = (ydoc: Y.Doc) =>
  new Editor({
    element: document.createElement("div"),
    extensions: [
      ...baseExtensions.map((extension) =>
        extension.name === "blockId" ? extension.configure({ updateDocument: true }) : extension,
      ),
      Collaboration.configure({ document: ydoc, field: "default" }),
    ],
  })

const idsOf = (json: JSONContent): Array<unknown> => [
  ...(json.type === "paragraph" || json.type === "heading" ? [json.attrs?.["id"]] : []),
  ...(json.content ?? []).flatMap(idsOf),
]

const paragraphs = (...texts: string[]): JsonNode => ({
  type: "doc",
  content: texts.map((text) => ({ type: "paragraph", content: [{ type: "text", text }] })),
})

describe("block ids", () => {
  test("a new heading gets an id, and splitting a block gives the new half its own id", () => {
    const editor = docEditor(new Y.Doc())
    editor.commands.insertContent({
      type: "heading",
      attrs: { level: 2 },
      content: [{ type: "text", text: "Plan" }],
    })
    editor.commands.insertContent({
      type: "paragraph",
      content: [{ type: "text", text: "first second" }],
    })
    const [heading] = editor.getJSON().content ?? []
    expect(heading?.attrs?.["id"]).toMatch(/^[a-z0-9]{6}$/)

    const end = editor.state.doc.content.size - 1
    editor.commands.setTextSelection(end - "second".length)
    editor.commands.splitBlock()
    const ids = idsOf(editor.getJSON())
    expect(ids.every((id) => typeof id === "string")).toBe(true)
    expect(new Set(ids).size).toBe(ids.length)
    editor.destroy()
  })

  test("an existing doc is not rewritten on load; the first local edit gives every block an id", async () => {
    const ydoc = jsonToYdoc(paragraphs("one", "two", "three"))
    const editor = docEditor(ydoc)
    expect(idsOf(editor.getJSON())).toEqual([null, null, null])

    editor.commands.setTextSelection(2)
    editor.commands.insertContent("x")
    // Right after the edit, in a transaction of its own.
    await Promise.resolve()
    const ids = idsOf(editor.getJSON())
    expect(ids).toHaveLength(3)
    expect(ids.every((id) => typeof id === "string")).toBe(true)
    expect(new Set(ids).size).toBe(3)
    editor.destroy()
  })

  test("the first local edit stays undoable, and undoing it keeps the ids it caused", async () => {
    const ydoc = jsonToYdoc(paragraphs("one", "two"))
    const other = new Y.Doc()
    Y.applyUpdate(other, Y.encodeStateAsUpdate(ydoc))
    ydoc.on("update", (update: Uint8Array) => Y.applyUpdate(other, update))
    const editor = docEditor(ydoc)
    expect(idsOf(editor.getJSON())).toEqual([null, null])

    editor.commands.setTextSelection(2)
    editor.commands.insertContent("x")
    await Promise.resolve()
    const ids = idsOf(editor.getJSON())
    expect(ids.every((id) => typeof id === "string")).toBe(true)
    expect(ydocToJson(other).content?.[0]?.content?.[0]?.text).toBe("oxne")

    expect(editor.commands.undo()).toBe(true)
    expect(editor.getText()).toBe("one\n\ntwo")
    expect(ydocToJson(other).content?.[0]?.content?.[0]?.text).toBe("one")
    expect(idsOf(editor.getJSON())).toEqual(ids)
    editor.destroy()
  })

  test("ids stay as assigned when a remote edit arrives, and remote blocks are not given ids", async () => {
    const local = new Y.Doc()
    const remote = new Y.Doc()
    local.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== "remote") Y.applyUpdate(remote, update, "local")
    })
    remote.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== "local") Y.applyUpdate(local, update, "remote")
    })
    const editor = docEditor(local)
    editor.commands.insertContent("mine")
    await Promise.resolve()
    const [mine] = idsOf(editor.getJSON())
    expect(mine).toMatch(/^[a-z0-9]{6}$/)

    // Another client appends a block without an id (an older client) and edits the first block.
    const fragment = remote.getXmlFragment("default")
    remote.transact(() => {
      const paragraph = new Y.XmlElement("paragraph")
      paragraph.insert(0, [new Y.XmlText("theirs")])
      fragment.insert(fragment.length, [paragraph])
      const first = fragment.get(0)
      if (first instanceof Y.XmlElement) (first.get(0) as Y.XmlText).insert(0, "and ")
    })
    expect(idsOf(editor.getJSON())).toEqual([mine, null])
    editor.destroy()
  })

  test("a block pasted with an id the doc already has gets a new one", async () => {
    const editor = docEditor(new Y.Doc())
    editor.commands.insertContent("original")
    await Promise.resolve()
    expect(idsOf(editor.getJSON())[0]).toMatch(/^[a-z0-9]{6}$/)
    const [original] = idsOf(editor.getJSON())
    editor.commands.insertContentAt(editor.state.doc.content.size, {
      type: "paragraph",
      attrs: { id: original },
      content: [{ type: "text", text: "copy" }],
    })
    const ids = idsOf(editor.getJSON())
    expect(ids).toHaveLength(2)
    expect(ids[0]).toBe(original)
    expect(ids[1]).not.toBe(original)
    expect(typeof ids[1]).toBe("string")
    editor.destroy()
  })

  test("task and chat editors keep ids but do not generate them", () => {
    const editor = new Editor({
      element: document.createElement("div"),
      extensions: baseExtensions,
      content: "<p>kept</p>",
    })
    editor.commands.insertContent("typed ")
    expect(idsOf(editor.getJSON())).toEqual([null])
    editor.destroy()
  })
})
