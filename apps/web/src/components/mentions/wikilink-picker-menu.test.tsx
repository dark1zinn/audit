import "../../../test/dom.ts"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import type { Editor, JSONContent, TiptapEditorHTMLElement } from "@tiptap/core"
import { StarterKit } from "@tiptap/starter-kit"
import { EditorContent, useEditor } from "@tiptap/react"
import { act, cleanup, waitFor, within } from "@testing-library/react"
import { useEffect, useRef } from "react"
import { Schema } from "effect"
import { DocAnchor, DocSwitchHit } from "@audit/domain/docs/schema"
import type { DocId, EntityId } from "@audit/domain/ids"
import { SearchHit, SearchResults } from "@audit/domain/search/schema"
import { BlockId, Wikilink } from "@audit/editor/extensions"
import { apiRequests, serveApi } from "../../../test/api.ts"
import { renderWithProviders } from "../../../test/render.tsx"
// Loaded after dom.ts registers the Lingui macro mock; static imports evaluate too early.
const { useWikilinkPicker, WikilinkPickerMenu } = await import("./wikilink-picker-menu.tsx")

const encodeHits = Schema.encodeSync(Schema.Array(SearchHit))
const encodeResults = Schema.encodeSync(SearchResults)
const encodeAnchors = Schema.encodeSync(Schema.Array(DocAnchor))
const encodeSwitch = Schema.encodeSync(Schema.Array(DocSwitchHit))

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}` as EntityId
const hit = (n: number, type: SearchHit["type"], title: string): SearchHit => ({
  entityId: id(n),
  type,
  title,
  snippet: "",
  url: `/x/${n}`,
  projectId: null,
  updatedAt: new Date(0),
})

const rosa = hit(1, "user", "Rosa Diaz")
const roadmap = hit(2, "doc", "Roadmap")
const roster = hit(3, "project", "Roster")
const rollout = hit(4, "task", "Rollout plan")
const secret = hit(5, "doc", "Road secrets")
const general = hit(6, "channel", "Roads team")
const current = id(10) as DocId

/** Search answers by prefix; Roadmap's anchors are served, every other doc's answer 404. */
const serve = () =>
  serveApi(({ url }) => {
    const q = (url.searchParams.get("q") ?? "").toLowerCase()
    const matching = (hits: ReadonlyArray<SearchHit>) =>
      hits.filter((entry) => entry.title.toLowerCase().startsWith(q))
    if (url.pathname === "/api/search/quick") {
      return Response.json(encodeHits(matching([rosa, roadmap, roster, rollout, general])))
    }
    if (url.pathname === "/api/search") {
      const types = url.searchParams.get("types")?.split(",") ?? []
      const hits = matching([rosa, roadmap, roster, rollout, secret, general]).filter((entry) =>
        types.includes(entry.type),
      )
      return Response.json(encodeResults({ hits, nextCursor: null }))
    }
    if (url.pathname === "/api/search/docs") {
      // "Quarterly planning" is also known as "Q3 plan".
      const alias: DocSwitchHit = {
        docId: id(7) as DocId,
        title: "Quarterly planning",
        icon: null,
        projectId: null,
        projectKey: null,
        match: "alias",
        text: "Q3 plan",
        updatedAt: new Date(0),
      }
      return Response.json(encodeSwitch("q3 plan".startsWith(q) ? [alias] : []))
    }
    if (url.pathname === `/api/docs/${roadmap.entityId}/anchors`) {
      return Response.json(
        encodeAnchors([
          { anchorId: "goals1", kind: "heading", text: "Goals", position: 0 },
          { anchorId: "risks1", kind: "heading", text: "Risks", position: 1 },
          { anchorId: "b1", kind: "block", text: "Ship the beta", position: 2 },
        ]),
      )
    }
    return undefined
  })

function DocLinkEditor({
  onCreateDoc,
}: {
  readonly onCreateDoc: (title: string) => Promise<{ id: string; title: string }>
}) {
  const ref = useRef<Editor | null>(null)
  const picker = useWikilinkPicker({
    docId: current,
    docTitle: "Current doc",
    editor: () => ref.current,
    onCreateDoc,
  })
  const editor = useEditor({
    extensions: [
      StarterKit,
      Wikilink,
      BlockId.configure({ updateDocument: false }),
      picker.extension,
    ],
    content: {
      type: "doc",
      content: [
        {
          type: "heading",
          attrs: { level: 2, id: "intro1" },
          content: [{ type: "text", text: "Intro" }],
        },
        {
          type: "paragraph",
          attrs: { id: "para1" },
          content: [{ type: "text", text: "Alpha block" }],
        },
        { type: "paragraph" },
      ],
    },
    editorProps: { attributes: { role: "textbox", "aria-label": "Doc" } },
  })
  useEffect(() => {
    ref.current = editor
  }, [editor])
  return (
    <>
      <WikilinkPickerMenu picker={picker} />
      <EditorContent editor={editor} />
    </>
  )
}

const editorOf = (textbox: HTMLElement): Editor => {
  const editor = (textbox as TiptapEditorHTMLElement).editor
  if (editor === undefined) throw new Error("not a Tiptap editor")
  return editor
}

const render = async (onCreateDoc = (title: string) => Promise.resolve({ id: id(9), title })) => {
  await renderWithProviders(<DocLinkEditor onCreateDoc={onCreateDoc} />)
  const editor = editorOf(await within(document.body).findByRole("textbox", { name: "Doc" }))
  act(() => void editor.commands.setTextSelection(editor.state.doc.content.size - 1))
  return editor
}

const type = (editor: Editor, text: string) => act(() => void editor.commands.insertContent(text))
const press = (editor: Editor, key: string) =>
  act(
    () => void editor.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })),
  )
const rows = () =>
  [...(document.querySelector('ul[aria-label="Link"]')?.querySelectorAll("button") ?? [])].map(
    (row) => row.textContent,
  )
const menuText = () => document.querySelector('ul[aria-label="Link"]')?.textContent ?? ""

const wikilinksOf = (json: JSONContent) => {
  const found: Array<JSONContent["attrs"]> = []
  const walk = (node: JSONContent) => {
    if (node.type === "wikilink") found.push(node.attrs)
    node.content?.forEach(walk)
  }
  walk(json)
  return found
}

beforeEach(serve)
afterEach(cleanup)

describe("[[ wikilink picker", () => {
  test("lists docs, tasks and people, plus creating a doc, and inserts a wikilink node", async () => {
    const editor = await render()
    type(editor, "See [[Ro")
    await waitFor(() =>
      expect(rows()).toEqual([
        "Rosa DiazPerson",
        "RoadmapDoc",
        "Rollout planTask",
        "Roads teamChannel",
        "Create doc “Ro”",
      ]),
    )
    press(editor, "ArrowDown")
    press(editor, "Enter")
    await waitFor(() =>
      expect(wikilinksOf(editor.getJSON())).toEqual([
        {
          targetType: "doc",
          targetId: roadmap.entityId,
          title: "Roadmap",
          anchor: null,
          alias: null,
        },
      ]),
    )
    expect(editor.getText()).not.toContain("[[")
  })

  test("the create row makes the doc and links it, keeping the alias", async () => {
    const titles: Array<string> = []
    const editor = await render((title) => {
      titles.push(title)
      return Promise.resolve({ id: id(9), title })
    })
    type(editor, "[[Road trip|the trip")
    await waitFor(() => expect(rows()).toEqual(["Create doc “Road trip”"]))
    press(editor, "Enter")
    await waitFor(() =>
      expect(wikilinksOf(editor.getJSON())).toEqual([
        { targetType: "doc", targetId: id(9), title: "Road trip", anchor: null, alias: "the trip" },
      ]),
    )
    expect(titles).toEqual(["Road trip"])
  })

  test("[[Doc# lists the doc's headings and links the chosen one by id", async () => {
    const editor = await render()
    type(editor, "[[Roadmap#ri")
    await waitFor(() => expect(rows()).toEqual(["RisksHeading"]))
    press(editor, "Enter")
    await waitFor(() =>
      expect(wikilinksOf(editor.getJSON())).toEqual([
        {
          targetType: "doc",
          targetId: roadmap.entityId,
          title: "Roadmap",
          anchor: "risks1",
          alias: null,
        },
      ]),
    )
  })

  test("[[Doc#^ lists the doc's blocks", async () => {
    const editor = await render()
    type(editor, "[[Roadmap#^")
    await waitFor(() => expect(rows()).toEqual(["Ship the betaBlock"]))
    press(editor, "Enter")
    await waitFor(() => expect(wikilinksOf(editor.getJSON())[0]?.["anchor"]).toBe("^b1"))
  })

  test("[[#^ lists the current doc's blocks from the live editor", async () => {
    const editor = await render()
    type(editor, "[[#^al")
    await waitFor(() => expect(rows()).toEqual(["Alpha blockBlock"]))
    press(editor, "Enter")
    await waitFor(() =>
      expect(wikilinksOf(editor.getJSON())).toEqual([
        {
          targetType: "doc",
          targetId: current,
          title: "Current doc",
          anchor: "^para1",
          alias: null,
        },
      ]),
    )
    expect(apiRequests.some((request) => request.url.pathname.endsWith("/anchors"))).toBe(false)
  })

  test("[[# lists the current doc's headings from the live editor, unsaved ones included", async () => {
    const editor = await render()
    act(
      () =>
        void editor.commands.insertContentAt(0, {
          type: "heading",
          attrs: { level: 3, id: "draft1" },
          content: [{ type: "text", text: "Introduction draft" }],
        }),
    )
    act(() => void editor.commands.setTextSelection(editor.state.doc.content.size - 1))
    type(editor, "[[#intro")
    await waitFor(() => expect(rows()).toEqual(["Introduction draftHeading", "IntroHeading"]))
    press(editor, "ArrowDown")
    press(editor, "Enter")
    await waitFor(() =>
      expect(wikilinksOf(editor.getJSON())).toEqual([
        {
          targetType: "doc",
          targetId: current,
          title: "Current doc",
          anchor: "intro1",
          alias: null,
        },
      ]),
    )
    expect(apiRequests.some((request) => request.url.pathname.startsWith("/api/search"))).toBe(
      false,
    )
  })

  test("[[~ lists channels only", async () => {
    const editor = await render()
    type(editor, "[[~ro")
    await waitFor(() => expect(rows()).toEqual(["Roads teamChannel"]))
    press(editor, "Enter")
    await waitFor(() =>
      expect(wikilinksOf(editor.getJSON())).toEqual([
        {
          targetType: "channel",
          targetId: general.entityId,
          title: "Roads team",
          anchor: null,
          alias: null,
        },
      ]),
    )
  })

  test("finds a doc by its alias and links its real title, showing the alias", async () => {
    const editor = await render()
    type(editor, "[[Q3 plan")
    await waitFor(() => expect(rows()).toEqual(["Q3 plan (Quarterly planning)Doc"]))
    press(editor, "Enter")
    await waitFor(() =>
      expect(wikilinksOf(editor.getJSON())).toEqual([
        {
          targetType: "doc",
          targetId: id(7),
          title: "Quarterly planning",
          anchor: null,
          alias: "Q3 plan",
        },
      ]),
    )
  })

  test("a doc whose anchors the server will not show lists nothing", async () => {
    const editor = await render()
    type(editor, "[[Road secrets#")
    await waitFor(() => expect(menuText()).toContain("No matches"))
    expect(rows()).toEqual([])
  })
})
