import "../../../test/dom.ts"
import { afterEach, describe, expect, test } from "bun:test"
import { Editor, type JSONContent, type Range } from "@tiptap/core"
import { act, cleanup, fireEvent, within } from "@testing-library/react"
import { extensions } from "@audit/editor/extensions"
import { renderWithProviders } from "../../../test/render.tsx"
import { MAX_ITEMS, SlashCommand, type SlashItem, type SlashState } from "./slash.ts"
// Loaded after dom.ts registers the Lingui macro mock; static imports evaluate too early.
const { SlashMenu } = await import("./slash-menu.tsx")
const { docSlashItems } = await import("./slash-items.ts")

/** The doc editor's own commands, with its out-of-document actions recorded. */
const docItems = () => {
  const asked: Array<{ readonly action: string; readonly range: Range }> = []
  const items = docSlashItems({
    pickImage: (range) => asked.push({ action: "image", range }),
    pickFile: (range) => asked.push({ action: "file", range }),
    embedTask: (range) => asked.push({ action: "task", range }),
  })
  return { items, asked }
}

/**
 * An editor with the doc schema and the slash command; `state()` is the menu as last reported,
 * `null` when closed, and `reports` every report in order.
 */
const makeEditor = (items: ReadonlyArray<SlashItem> = docItems().items) => {
  const reports: Array<SlashState | null> = []
  const editor = new Editor({
    element: document.createElement("div"),
    extensions: [...extensions, SlashCommand.configure({ onState: (next) => reports.push(next) })],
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

/** Types `/query` on an empty line and runs the highlighted command with Enter. */
const run = async (query: string) => {
  const { items, asked } = docItems()
  const { editor } = makeEditor(items)
  await type(editor, `/${query}`)
  press(editor, "Enter")
  return { editor, asked }
}

afterEach(cleanup)

describe("slash command menu", () => {
  test("/ at the start of a line offers every command of the doc editor", async () => {
    const { editor, state } = makeEditor()
    await type(editor, "/")
    expect(titles(state())).toEqual([
      "Heading 1",
      "Heading 2",
      "Heading 3",
      "Bulleted list",
      "Numbered list",
      "Checklist",
      "Quote",
      "Code block",
      "Divider",
      "Table",
      "Callout",
      "Image",
      "File attachment",
      "Embed task",
      "Embed doc or section",
    ])
    expect(highlighted(state())).toBe("Heading 1")
    editor.destroy()
  })

  test("the query filters by title and by keyword, ignoring case", async () => {
    const { editor, state } = makeEditor()
    await type(editor, "/HEAD")
    expect(titles(state())).toEqual(["Heading 1", "Heading 2", "Heading 3", "Embed doc or section"])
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
    expect(highlighted(state())).toBe("Embed doc or section")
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
    expect(firstBlock(editor)).toMatchObject({
      type: "heading",
      attrs: { level: 2 },
      content: [{ type: "text", text: "Plan" }],
    })
    expect(state()).toBeNull()
    editor.destroy()
  })

  test("each block command builds its block in place of the empty line", async () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["h3", "heading"],
      ["ul", "bulletList"],
      ["ordered", "orderedList"],
      ["todo", "taskList"],
      ["blockquote", "blockquote"],
      ["snippet", "codeBlock"],
      ["hr", "horizontalRule"],
      ["grid", "table"],
      ["callout", "callout"],
    ]
    for (const [query, node] of cases) {
      const { editor } = await run(query)
      expect([query, firstBlock(editor)?.type]).toEqual([query, node])
      expect(editor.getText()).not.toContain(`/${query}`)
      editor.destroy()
    }
  })

  test("image, file and task commands hand the typed range to the editor's actions", async () => {
    for (const [query, action] of [
      ["picture", "image"],
      ["attach", "file"],
      ["ticket", "task"],
    ] as const) {
      const { editor, asked } = await run(query)
      expect(asked.map((entry) => entry.action)).toEqual([action])
      expect(asked[0]?.range).toEqual({ from: 1, to: 2 + query.length })
      editor.destroy()
    }
  })

  test("the embed command types the ![[ trigger in place of the query", async () => {
    const { editor } = await run("transclude")
    expect(editor.getText()).toBe("![[")
    editor.destroy()
  })

  test("narrowing the list keeps the highlight on a listed command", async () => {
    const { editor, state } = makeEditor()
    await type(editor, "/")
    press(editor, "ArrowUp")
    expect(highlighted(state())).toBe("Embed doc or section")
    await type(editor, "he")
    expect(highlighted(state())).toBe("Embed doc or section")
    await type(editor, "a")
    expect(titles(state())).toEqual(["Heading 1", "Heading 2", "Heading 3", "Embed doc or section"])
    expect(highlighted(state())).toBe("Embed doc or section")
    editor.destroy()
  })

  test("when the highlighted command drops out, the first match is highlighted", async () => {
    const { editor, state } = makeEditor()
    await type(editor, "/")
    press(editor, "ArrowUp")
    await type(editor, "code")
    expect(highlighted(state())).toBe("Code block")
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

  test(`at most ${MAX_ITEMS} commands are listed`, async () => {
    const [first] = docItems().items
    const many = Array.from({ length: MAX_ITEMS + 5 }, (_, index) => ({
      ...first!,
      key: `item-${index}`,
      title: `Item ${index}`,
    }))
    const { editor, state } = makeEditor(many)
    await type(editor, "/item")
    expect(state()?.items).toHaveLength(MAX_ITEMS)
    editor.destroy()
  })
})

describe("SlashMenu", () => {
  const rect = new DOMRect(10, 10, 0, 16)

  test("lists the commands with the highlighted one marked, and runs a clicked one", async () => {
    const { items } = docItems()
    const chosen: Array<string> = []
    await renderWithProviders(
      <SlashMenu
        state={{ items, index: 3, loading: false, rect, select: (item) => chosen.push(item.key) }}
      />,
    )
    const menu = within(document.body)
    const buttons = menu.getAllByRole("button")
    expect(buttons.map((button) => button.textContent)).toEqual(items.map((item) => item.title))
    expect(menu.getByRole("button", { name: "Bulleted list" }).getAttribute("aria-current")).toBe(
      "true",
    )
    act(() => void fireEvent.mouseDown(menu.getByRole("button", { name: "Quote" })))
    expect(chosen).toEqual(["quote"])
  })

  test("keeps the highlighted command scrolled into view", async () => {
    const { items } = docItems()
    const scrolled: Array<string | null> = []
    const original = HTMLElement.prototype.scrollIntoView
    HTMLElement.prototype.scrollIntoView = function () {
      scrolled.push(this.textContent)
    }
    try {
      const state = { items, index: items.length - 1, loading: false, rect, select: () => {} }
      await renderWithProviders(<SlashMenu state={state} />)
      expect(scrolled.at(-1)).toBe("Embed doc or section")
    } finally {
      HTMLElement.prototype.scrollIntoView = original
    }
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
