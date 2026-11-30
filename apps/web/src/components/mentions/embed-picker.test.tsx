import "../../../test/dom.ts"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import type { Editor, JSONContent, TiptapEditorHTMLElement } from "@tiptap/core"
import { StarterKit } from "@tiptap/starter-kit"
import { EditorContent, useEditor } from "@tiptap/react"
import { act, cleanup, waitFor, within } from "@testing-library/react"
import { useEffect, useRef } from "react"
import { Schema } from "effect"
import { DocAnchor } from "@audit/domain/docs/schema"
import type { DocId, EntityId } from "@audit/domain/ids"
import { SearchHit, SearchResults } from "@audit/domain/search/schema"
import { Embed, Wikilink } from "@audit/editor/extensions"
import { serveApi } from "../../../test/api.ts"
import { renderWithProviders } from "../../../test/render.tsx"
// Loaded after dom.ts registers the Lingui macro mock; static imports evaluate too early.
const { useWikilinkPicker, WikilinkPickerMenu } = await import("./wikilink-picker-menu.tsx")
const { EmbedPicker } = await import("./embed-picker.ts")

const roadmap: SearchHit = {
  entityId: "00000000-0000-4000-8000-000000000002" as EntityId,
  type: "doc",
  title: "Roadmap",
  snippet: "",
  url: "/x/2",
  projectId: null,
  updatedAt: new Date(0),
}
const photo: SearchHit = {
  ...roadmap,
  entityId: "00000000-0000-4000-8000-000000000003" as EntityId,
  type: "file",
  title: "photo.png",
}
const current = "00000000-0000-4000-8000-000000000010" as DocId

const serve = () =>
  serveApi(({ url }) => {
    if (url.pathname === "/api/search/quick") {
      const q = (url.searchParams.get("q") ?? "").toLowerCase()
      const hits = [roadmap, photo].filter((hit) => hit.title.toLowerCase().startsWith(q))
      return Response.json(Schema.encodeSync(Schema.Array(SearchHit))(hits))
    }
    if (url.pathname === "/api/search") {
      return Response.json(Schema.encodeSync(SearchResults)({ hits: [roadmap], nextCursor: null }))
    }
    if (url.pathname === `/api/docs/${roadmap.entityId}/anchors`) {
      return Response.json(
        Schema.encodeSync(Schema.Array(DocAnchor))([
          { anchorId: "goals1", kind: "heading", text: "Goals", position: 0 },
        ]),
      )
    }
    return undefined
  })

/** A doc editor with both pickers, as the collaborative editor has them. */
function EmbedEditor() {
  const ref = useRef<Editor | null>(null)
  const options = {
    docId: current,
    docTitle: "Current doc",
    editor: () => ref.current,
    onCreateDoc: (title: string) => Promise.resolve({ id: current as string, title }),
  }
  const wikilink = useWikilinkPicker(options)
  const embed = useWikilinkPicker({ ...options, picker: EmbedPicker, files: true })
  const editor = useEditor({
    extensions: [StarterKit, Wikilink, Embed, wikilink.extension, embed.extension],
    content: { type: "doc", content: [{ type: "paragraph" }] },
    editorProps: { attributes: { role: "textbox", "aria-label": "Doc" } },
  })
  useEffect(() => {
    ref.current = editor
  }, [editor])
  return (
    <>
      <WikilinkPickerMenu picker={wikilink} />
      <WikilinkPickerMenu picker={embed} />
      <EditorContent editor={editor} />
    </>
  )
}

const nodesOf = (json: JSONContent, type: string) => {
  const found: Array<JSONContent["attrs"]> = []
  const walk = (node: JSONContent) => {
    if (node.type === type) found.push(node.attrs)
    node.content?.forEach(walk)
  }
  walk(json)
  return found
}

const menus = () => document.querySelectorAll('ul[aria-label="Link"]')
const rows = () => [...(menus()[0]?.querySelectorAll("button") ?? [])].map((b) => b.textContent)

beforeEach(serve)
afterEach(cleanup)

const render = async () => {
  await renderWithProviders(<EmbedEditor />)
  const textbox = await within(document.body).findByRole("textbox", { name: "Doc" })
  const editor = (textbox as TiptapEditorHTMLElement).editor
  if (editor === undefined) throw new Error("not a Tiptap editor")
  return editor
}

const press = (editor: Editor, key: string) =>
  act(
    () => void editor.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })),
  )

describe("![[ embed picker", () => {
  test("lists a doc's headings and inserts an embed of the chosen section", async () => {
    const editor = await render()
    act(() => void editor.commands.insertContent("![[Roadmap#Go"))

    await waitFor(() => expect(rows()).toEqual(["GoalsHeading"]))
    // Only the embed picker opened: the [[ picker leaves ![[ alone.
    expect(menus()).toHaveLength(1)
    press(editor, "Enter")
    await waitFor(() =>
      expect(nodesOf(editor.getJSON(), "embed")).toEqual([
        { targetType: "doc", targetId: roadmap.entityId, anchor: "goals1", title: "Roadmap" },
      ]),
    )
    // The embed takes the trigger's paragraph, with nothing left behind but room to type after it.
    expect(editor.getJSON().content?.map((node) => node.type)).toEqual(["embed", "paragraph"])
    expect(nodesOf(editor.getJSON(), "wikilink")).toEqual([])
    expect(editor.getText()).not.toContain("[[")
  })

  test("lists stored files, which only ![[ offers, and embeds the chosen one", async () => {
    const editor = await render()
    act(() => void editor.commands.insertContent("![[pho"))
    await waitFor(() => expect(rows()).toEqual(["photo.pngFile", "Create doc “pho”"]))
    press(editor, "Enter")
    await waitFor(() =>
      expect(nodesOf(editor.getJSON(), "embed")).toEqual([
        { targetType: "file", targetId: photo.entityId, anchor: null, title: "photo.png" },
      ]),
    )

    act(() => void editor.commands.insertContent("[[pho"))
    await waitFor(() => expect(menus()).toHaveLength(1))
    await waitFor(() => expect(rows()).toEqual(["Create doc “pho”"]))
  })
})
