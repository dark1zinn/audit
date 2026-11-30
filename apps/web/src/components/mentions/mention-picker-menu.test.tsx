import "../../../test/dom.ts"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import type { Editor, JSONContent, TiptapEditorHTMLElement } from "@tiptap/core"
import { StarterKit } from "@tiptap/starter-kit"
import { EditorContent, useEditor } from "@tiptap/react"
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react"
import { Schema } from "effect"
import type { EntityId } from "@audit/domain/ids"
import { SearchHit, SearchResults } from "@audit/domain/search/schema"
import { Mention } from "@audit/editor/extensions"
import { apiRequests, serveApi } from "../../../test/api.ts"
import { renderWithProviders } from "../../../test/render.tsx"
import { WikilinkPicker, type MentionItem } from "./mention-picker.ts"
// Loaded after dom.ts registers the Lingui macro mock; static imports evaluate too early.
const { RichEditor } = await import("../task-panel/rich-editor.tsx")
const { MentionPickerMenu, useMentionPicker } = await import("./mention-picker-menu.tsx")

const encodeHits = Schema.encodeSync(Schema.Array(SearchHit))
const encodeResults = Schema.encodeSync(SearchResults)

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

/** Quick find answers `Ro` with a person, a doc and a project; type search answers per type. */
const serveSearch = () =>
  serveApi(({ url }) => {
    const q = url.searchParams.get("q") ?? ""
    const matching = (hits: ReadonlyArray<SearchHit>) =>
      hits.filter((entry) => entry.title.toLowerCase().startsWith(q.toLowerCase()))
    if (url.pathname === "/api/search/quick") {
      return Response.json(encodeHits(matching([rosa, roadmap, roster, rollout])))
    }
    if (url.pathname === "/api/search") {
      const types = url.searchParams.get("types")?.split(",") ?? []
      const hits = matching([rosa, roadmap, roster, rollout]).filter((entry) =>
        types.includes(entry.type),
      )
      return Response.json(encodeResults({ hits, nextCursor: null }))
    }
    return undefined
  })

const page = () => within(document.body)

/** The Tiptap editor behind the rendered `textbox`. */
const editorOf = (textbox: HTMLElement): Editor => {
  const editor = (textbox as TiptapEditorHTMLElement).editor
  if (editor === undefined) throw new Error("not a Tiptap editor")
  return editor
}

const type = (editor: Editor, text: string) => act(() => void editor.commands.insertContent(text))

/** Presses `key` inside the editor, as the user would while the picker is open. */
const press = (editor: Editor, key: string) =>
  act(
    () => void editor.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })),
  )

/**
 * The picker's row buttons. A plain selector: role queries over a rendered editor are slow enough
 * in happy-dom to starve `waitFor`.
 */
const rowButtons = () => [...(menu()?.querySelectorAll("button") ?? [])]

const menu = () => document.querySelector<HTMLElement>('ul[aria-label="Mention"]')

const tabs = () => [...document.querySelectorAll<HTMLElement>('[role="tab"]')]

const tab = (name: string) => {
  const found = tabs().find((entry) => entry.textContent === name)
  if (found === undefined) throw new Error(`No tab named ${name}`)
  return found
}

/** The menu rows, as "label type" text, in order. */
const rows = () => rowButtons().map((row) => row.textContent)

/** The row whose label starts with `label`. */
const row = (label: string) => {
  const found = rowButtons().find((button) => button.textContent?.startsWith(label))
  if (found === undefined) throw new Error(`No row ${label}`)
  return found
}

/** The first paragraph, as its text runs and node types. */
const paragraphOf = (editor: Editor) => {
  const json: JSONContent = editor.getJSON()
  return json.content?.[0]?.content?.map((node) => node.text ?? node.type)
}

const current = () =>
  rowButtons().find((button) => button.getAttribute("aria-current") === "true")?.textContent

const mentionsOf = (json: JSONContent) => {
  const found: Array<JSONContent["attrs"]> = []
  const walk = (node: JSONContent) => {
    if (node.type === "mention") found.push(node.attrs)
    node.content?.forEach(walk)
  }
  walk(json)
  return found
}

const renderRichEditor = async () => {
  await renderWithProviders(<RichEditor value={null} editable label="Description" />)
  return editorOf(await page().findByRole("textbox", { name: "Description" }))
}

beforeEach(serveSearch)
afterEach(cleanup)

describe("@ mention picker", () => {
  test("lists the quick-find hits for the typed query, leaving out what cannot be mentioned", async () => {
    const editor = await renderRichEditor()
    type(editor, "Hi @Ro")
    await waitFor(() =>
      expect(rows()).toEqual(["Rosa DiazPerson", "RoadmapDoc", "Rollout planTask"]),
    )
    expect(apiRequests.at(-1)?.url.searchParams.get("q")).toBe("Ro")
  })

  test("typing on narrows the list", async () => {
    const editor = await renderRichEditor()
    type(editor, "@Ro")
    await waitFor(() => expect(rows()).toHaveLength(3))
    type(editor, "a")
    await waitFor(() => expect(rows()).toEqual(["RoadmapDoc"]))
  })

  test("arrow keys move the highlight and wrap around", async () => {
    const editor = await renderRichEditor()
    type(editor, "@Ro")
    await waitFor(() => expect(rows()).toHaveLength(3))
    expect(current()).toBe("Rosa DiazPerson")
    press(editor, "ArrowDown")
    expect(current()).toBe("RoadmapDoc")
    press(editor, "ArrowUp")
    press(editor, "ArrowUp")
    expect(current()).toBe("Rollout planTask")
    press(editor, "ArrowDown")
    expect(current()).toBe("Rosa DiazPerson")
  })

  test("Enter inserts the highlighted item as a mention in place of the typed trigger", async () => {
    const editor = await renderRichEditor()
    type(editor, "Ask @Ro")
    await waitFor(() => expect(rows()).toHaveLength(3))
    press(editor, "ArrowDown")
    press(editor, "Enter")
    expect(mentionsOf(editor.getJSON())).toEqual([
      { id: roadmap.entityId, type: "doc", label: "Roadmap" },
    ])
    expect(paragraphOf(editor)).toEqual(["Ask ", "mention", " "])
    expect(menu()).toBeNull()
  })

  test("clicking a row inserts that item", async () => {
    const editor = await renderRichEditor()
    type(editor, "@Ro")
    await waitFor(() => expect(rows()).toHaveLength(3))
    act(() => void fireEvent.mouseDown(row("Rosa Diaz")))
    expect(mentionsOf(editor.getJSON())).toEqual([
      { id: rosa.entityId, type: "user", label: "Rosa Diaz" },
    ])
  })

  test("a type tab searches that type only", async () => {
    const editor = await renderRichEditor()
    type(editor, "@Ro")
    await waitFor(() => expect(rows()).toHaveLength(3))
    act(() => void fireEvent.mouseDown(tab("Tasks")))
    await waitFor(() => expect(rows()).toEqual(["Rollout planTask"]))
    const search = apiRequests.findLast((request) => request.url.pathname === "/api/search")
    expect(search?.url.searchParams.get("types")).toBe("task")
    expect(tab("Tasks").getAttribute("aria-selected")).toBe("true")
  })

  test("a query nothing matches says so", async () => {
    const editor = await renderRichEditor()
    type(editor, "@Zed")
    await waitFor(() => expect(menu()?.textContent).toBe("No matches"))
    press(editor, "Enter")
    expect(mentionsOf(editor.getJSON())).toEqual([])
  })
})

/** An editor with the `[[` picker as the doc editor configures it: docs and tasks, create-doc. */
function WikilinkEditor({
  onCreateDoc,
}: {
  readonly onCreateDoc: (title: string) => Promise<MentionItem>
}) {
  const picker = useMentionPicker({ picker: WikilinkPicker, types: ["doc", "task"], onCreateDoc })
  const editor = useEditor({
    extensions: [StarterKit, Mention, picker.extension],
    editorProps: { attributes: { role: "textbox", "aria-label": "Doc" } },
  })
  return (
    <>
      <MentionPickerMenu picker={picker} />
      <EditorContent editor={editor} />
    </>
  )
}

describe("[[ wikilink picker", () => {
  const created: MentionItem = { id: id(9), type: "doc", label: "Road trip" }

  const renderWikilink = async (onCreateDoc = (_title: string) => Promise.resolve(created)) => {
    await renderWithProviders(<WikilinkEditor onCreateDoc={onCreateDoc} />)
    return editorOf(await page().findByRole("textbox", { name: "Doc" }))
  }

  test("offers docs and tasks only, plus creating a doc named after the query", async () => {
    const editor = await renderWikilink()
    type(editor, "See [[Ro")
    await waitFor(() =>
      expect(rows()).toEqual(["RoadmapDoc", "Rollout planTask", "Create doc “Ro”"]),
    )
    expect(tabs().map((entry) => entry.textContent)).toEqual(["All", "Tasks", "Docs"])
  })

  test("the create row makes the doc and links it in place of the typed [[ text", async () => {
    const titles: Array<string> = []
    const editor = await renderWikilink((title) => {
      titles.push(title)
      return Promise.resolve(created)
    })
    type(editor, "See [[Road trip")
    await waitFor(() => expect(rows()).toEqual(["Create doc “Road trip”"]))
    press(editor, "Enter")
    await waitFor(() =>
      expect(mentionsOf(editor.getJSON())).toEqual([
        { id: created.id, type: "doc", label: "Road trip" },
      ]),
    )
    expect(titles).toEqual(["Road trip"])
    expect(editor.getText()).not.toContain("[[")
  })

  test("the Tasks tab drops the create row", async () => {
    const editor = await renderWikilink()
    type(editor, "[[Ro")
    await waitFor(() => expect(rows()).toHaveLength(3))
    act(() => void fireEvent.mouseDown(tab("Tasks")))
    await waitFor(() => expect(rows()).toEqual(["Rollout planTask"]))
  })
})
