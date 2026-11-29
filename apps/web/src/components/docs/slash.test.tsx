import "../../../test/dom.ts"
import { afterEach, describe, expect, test } from "bun:test"
import { Editor, type JSONContent } from "@tiptap/core"
import { StarterKit } from "@tiptap/starter-kit"
import { act, cleanup, fireEvent, within } from "@testing-library/react"
import { renderWithProviders } from "../../../test/render.tsx"
import { SlashCommand, type SlashItem, type SlashState } from "./slash.ts"
// Loaded after dom.ts registers the Lingui macro mock; static imports evaluate too early.
const { SlashMenu } = await import("./slash-menu.tsx")

/** A few of the doc editor's block commands, built the same way. */
const blocks: ReadonlyArray<SlashItem> = [
  {
    key: "h1",
    title: "Heading 1",
    keywords: ["h1", "title"],
    run: (editor, range) =>
      editor.chain().focus().deleteRange(range).setNode("heading", { level: 1 }).run(),
  },
  {
    key: "h2",
    title: "Heading 2",
    keywords: ["h2"],
    run: (editor, range) =>
      editor.chain().focus().deleteRange(range).setNode("heading", { level: 2 }).run(),
  },
  {
    key: "bullets",
    title: "Bulleted list",
    keywords: ["ul", "list"],
    run: (editor, range) => editor.chain().focus().deleteRange(range).toggleBulletList().run(),
  },
  {
    key: "quote",
    title: "Quote",
    keywords: ["blockquote"],
    run: (editor, range) => editor.chain().focus().deleteRange(range).toggleBlockquote().run(),
  },
  {
    key: "divider",
    title: "Divider",
    keywords: ["hr", "line"],
    run: (editor, range) => editor.chain().focus().deleteRange(range).setHorizontalRule().run(),
  },
]

/**
 * An editor with the slash command; `state()` is the menu as last reported, `null` when closed,
 * and `reports` every report in order.
 */
const makeEditor = (items: ReadonlyArray<SlashItem> = blocks) => {
  const reports: Array<SlashState | null> = []
  const editor = new Editor({
    element: document.createElement("div"),
    extensions: [StarterKit, SlashCommand.configure({ onState: (next) => reports.push(next) })],
    content: "<p></p>",
  })
  Object.assign(editor.storage.slashCommand, { items })
  return { editor, reports, state: () => reports.at(-1) ?? null }
}

const titles = (state: SlashState | null) => state?.items.map((item) => item.title)
const highlighted = (state: SlashState | null) =>
  state === null ? undefined : state.items[state.index]?.title

const press = (editor: Editor, key: string) =>
  editor.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }))

/** The first block of the document. */
const firstBlock = (editor: Editor): JSONContent | undefined => editor.getJSON().content?.[0]

/** Types `text`, then lets the suggestion plugin resolve its (asynchronous) item list. */
const type = async (editor: Editor, text: string) => {
  editor.commands.insertContent(text)
  await Bun.sleep(0)
}

afterEach(cleanup)

describe("slash command menu", () => {
  test("/ at the start of a line offers every command", async () => {
    const { editor, state } = makeEditor()
    await type(editor, "/")
    expect(titles(state())).toEqual(blocks.map((item) => item.title))
    expect(highlighted(state())).toBe("Heading 1")
    editor.destroy()
  })

  test("the query filters by title and by keyword, ignoring case", async () => {
    const { editor, state } = makeEditor()
    await type(editor, "/HEAD")
    expect(titles(state())).toEqual(["Heading 1", "Heading 2"])
    editor.commands.setContent("<p></p>")
    await type(editor, "/h2")
    expect(titles(state())).toEqual(["Heading 2"])
    editor.commands.setContent("<p></p>")
    await type(editor, "/hr")
    expect(titles(state())).toEqual(["Divider"])
    editor.destroy()
  })

  test("/ inside a word does not open the menu, after a space it does", async () => {
    const { editor, state } = makeEditor()
    await type(editor, "and/or")
    expect(state()).toBeNull()
    await type(editor, " /quo")
    expect(titles(state())).toEqual(["Quote"])
    editor.destroy()
  })

  test("a space ends the command and closes the menu", async () => {
    const { editor, state } = makeEditor()
    await type(editor, "/head")
    expect(state()).not.toBeNull()
    await type(editor, " ")
    expect(state()).toBeNull()
    editor.destroy()
  })

  test("arrow keys move the highlight and wrap around", async () => {
    const { editor, state } = makeEditor()
    await type(editor, "/")
    press(editor, "ArrowUp")
    expect(highlighted(state())).toBe("Divider")
    press(editor, "ArrowDown")
    press(editor, "ArrowDown")
    expect(highlighted(state())).toBe("Heading 2")
    editor.destroy()
  })

  test("Enter runs the highlighted command in place of the typed /query", async () => {
    const { editor, state } = makeEditor()
    await type(editor, "Plan")
    editor.commands.setTextSelection(1)
    await type(editor, "/head")
    press(editor, "ArrowDown")
    press(editor, "Enter")
    expect(firstBlock(editor)).toEqual({
      type: "heading",
      attrs: { level: 2 },
      content: [{ type: "text", text: "Plan" }],
    })
    expect(state()).toBeNull()
    editor.destroy()
  })

  test("a block command replaces the empty line it was typed on", async () => {
    const { editor } = makeEditor()
    await type(editor, "/list")
    press(editor, "Enter")
    expect(firstBlock(editor)).toEqual({
      type: "bulletList",
      content: [{ type: "listItem", content: [{ type: "paragraph" }] }],
    })
    expect(editor.getText()).not.toContain("/")
    editor.destroy()
  })

  test("narrowing the list keeps the highlight on a listed command", async () => {
    const { editor, state } = makeEditor()
    await type(editor, "/")
    press(editor, "ArrowUp")
    expect(highlighted(state())).toBe("Divider")
    await type(editor, "h2")
    expect(highlighted(state())).toBe("Heading 2")
    press(editor, "Enter")
    expect(firstBlock(editor)).toMatchObject({ type: "heading", attrs: { level: 2 } })
    editor.destroy()
  })

  test("the highlighted command stays highlighted while it is still listed", async () => {
    const { editor, state } = makeEditor()
    await type(editor, "/")
    press(editor, "ArrowUp")
    expect(highlighted(state())).toBe("Divider")
    await type(editor, "h")
    expect(titles(state())).toEqual(["Heading 1", "Heading 2", "Divider"])
    expect(highlighted(state())).toBe("Divider")
    await type(editor, "r")
    expect(highlighted(state())).toBe("Divider")
    press(editor, "Enter")
    expect(firstBlock(editor)?.type).toBe("horizontalRule")
    editor.destroy()
  })

  test("when the highlighted command drops out, the first match is highlighted", async () => {
    const { editor, state } = makeEditor()
    await type(editor, "/")
    press(editor, "ArrowUp")
    await type(editor, "head")
    expect(highlighted(state())).toBe("Heading 1")
    editor.destroy()
  })

  test("while the list is recomputed for a new query, the menu keeps the last list", async () => {
    const { editor, reports } = makeEditor()
    await type(editor, "/")
    press(editor, "ArrowDown")
    const before = reports.length
    await type(editor, "h")
    const during = reports.slice(before)
    expect(during.some((report) => report?.loading === true)).toBe(true)
    for (const report of during) {
      expect(report?.items.length).toBeGreaterThan(0)
      expect(highlighted(report ?? null)).toBe("Heading 2")
    }
    editor.destroy()
  })

  test("Enter with no match leaves the text alone", async () => {
    const { editor } = makeEditor()
    await type(editor, "/zzz")
    press(editor, "Enter")
    expect(editor.getText()).toContain("/zzz")
    editor.destroy()
  })

  test("at most twelve commands are listed", async () => {
    const many = Array.from({ length: 15 }, (_, index) => ({
      ...blocks[0]!,
      key: `item-${index}`,
      title: `Item ${index}`,
    }))
    const { editor, state } = makeEditor(many)
    await type(editor, "/item")
    expect(state()?.items).toHaveLength(12)
    editor.destroy()
  })
})

describe("SlashMenu", () => {
  const rect = new DOMRect(10, 10, 0, 16)

  test("lists the commands with the highlighted one marked, and runs a clicked one", async () => {
    const chosen: Array<string> = []
    await renderWithProviders(
      <SlashMenu
        state={{
          items: blocks,
          index: 2,
          loading: false,
          rect,
          select: (item) => chosen.push(item.key),
        }}
      />,
    )
    const menu = within(document.body)
    const buttons = menu.getAllByRole("button")
    expect(buttons.map((button) => button.textContent)).toEqual(blocks.map((item) => item.title))
    expect(menu.getByRole("button", { name: "Bulleted list" }).getAttribute("aria-current")).toBe(
      "true",
    )
    act(() => void fireEvent.mouseDown(menu.getByRole("button", { name: "Quote" })))
    expect(chosen).toEqual(["quote"])
  })

  test("says so when nothing matches", async () => {
    await renderWithProviders(
      <SlashMenu state={{ items: [], index: 0, loading: false, rect, select: () => {} }} />,
    )
    expect(within(document.body).getByText("No matches")).toBeTruthy()
  })

  test("shows no empty state while the first list is being computed", async () => {
    await renderWithProviders(
      <SlashMenu state={{ items: [], index: 0, loading: true, rect, select: () => {} }} />,
    )
    expect(within(document.body).queryByText("No matches")).toBeNull()
    expect(document.querySelector('[aria-label="Insert block"]')).toBeNull()
  })
})
