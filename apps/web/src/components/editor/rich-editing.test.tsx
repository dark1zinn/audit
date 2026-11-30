import "../../../test/dom.ts"
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { Editor, type JSONContent } from "@tiptap/core"
import { act, cleanup } from "@testing-library/react"
import type { ChannelId } from "@audit/domain/ids"
import { serveApi } from "../../../test/api.ts"
import { blocksOf, editorOf, typeInto } from "../../../test/editor.ts"
import { renderWithProviders } from "../../../test/render.tsx"

// Dynamic: the Lingui macro mock in test/dom.ts must be installed before the import graph loads.
const { RichEditor } = await import("../task-panel/rich-editor.tsx")
const { Composer } = await import("../chat/composer.tsx")
const { baseExtensions } = await import("../docs/editor-extensions.ts")
const { LinkNavigation } = await import("./link-navigation.ts")

const opened: Array<ReadonlyArray<unknown>> = []
const originalOpen = window.open

/** Editors made outside React, torn down after each test so their DOM does not leak. */
const created: Editor[] = []

beforeEach(() => {
  serveApi(() => undefined)
  opened.length = 0
  window.open = mock((...args: ReadonlyArray<unknown>) => {
    opened.push(args)
    return null
  }) as unknown as typeof window.open
})
afterEach(() => {
  cleanup()
  window.open = originalOpen
  for (const editor of created.splice(0)) {
    editor.view.dom.parentElement?.remove()
    editor.destroy()
  }
})

/** A fresh editor with the docs extension set (the collab editor adds only Yjs on top). */
const docsEditor = (content?: JSONContent, editable = true) => {
  const element = document.createElement("div")
  document.body.append(element)
  const editor = new Editor({
    element,
    extensions: [...baseExtensions, LinkNavigation.configure({ navigate: () => undefined })],
    editable,
    ...(content === undefined ? {} : { content }),
  })
  created.push(editor)
  return editor
}

/** Types `markdown` into an empty editor and returns the top-level blocks it became. */
const typed = async (editor: Editor, markdown: string) => {
  await typeInto(editor, markdown)
  return blocksOf(editor).filter(([type, text]) => !(type === "paragraph" && text === ""))
}

const firstMarks = (editor: Editor) =>
  editor
    .getJSON()
    .content?.[0]?.content?.flatMap((node) => (node.marks ?? []).map((mark) => mark.type))

/** The task description editor (also used for event descriptions and comments). */
const renderTaskEditor = async () => {
  const view = await renderWithProviders(<RichEditor value={null} label="Description" />)
  return editorOf(await view.findByRole("textbox", { name: "Description" }))
}

const renderComposer = async () => {
  const view = await renderWithProviders(
    <Composer
      channelId={"00000000-0000-4000-8000-000000000009" as ChannelId}
      placeholder="Message"
      submitLabel="Send"
      onSubmit={async () => undefined}
    />,
  )
  return editorOf(await view.findByRole("textbox", { name: "Message" }))
}

const withLinks = (editable: boolean, navigate: (path: string) => void) => {
  const element = document.createElement("div")
  document.body.append(element)
  const editor = new Editor({
    element,
    editable,
    extensions: [...baseExtensions, LinkNavigation.configure({ navigate })],
    content: {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "app", marks: [{ type: "link", attrs: { href: "/p/ENG" } }] },
            { type: "text", text: " " },
            {
              type: "text",
              text: "site",
              marks: [{ type: "link", attrs: { href: "https://example.com/x" } }],
            },
          ],
        },
      ],
    },
  })
  created.push(editor)
  return editor
}
const click = (editor: Editor, label: string, init: MouseEventInit = {}) => {
  const anchor = [...editor.view.dom.querySelectorAll("a")].find((a) => a.textContent === label)
  if (anchor === undefined) throw new Error(`no link ${label}`)
  const event = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...init })
  anchor.dispatchEvent(event)
  return event
}

/** The Markdown every full editing surface turns into structure while typing. */
const FULL_DIALECT: Array<[string, string[][]]> = [
  ["# Title", [["heading", "Title"]]],
  ["### Small", [["heading", "Small"]]],
  ["- one\ntwo", [["bulletList", "onetwo"]]],
  ["1. first", [["orderedList", "first"]]],
  ["[ ] open", [["taskList", "open"]]],
  ["- [x] done", [["taskList", "done"]]],
  ["> quoted", [["blockquote", "quoted"]]],
  ["```ts\nconst a = 1", [["codeBlock", "const a = 1"]]],
  ["---", [["horizontalRule", ""]]],
]

const INLINE: ReadonlyArray<readonly [string, string]> = [
  ["**bold** ", "bold"],
  ["*italic* ", "italic"],
  ["~~gone~~ ", "strike"],
  ["`code` ", "code"],
  ["[site](https://example.com) ", "link"],
  ["see https://example.com ", "link"],
]

describe("typing Markdown in the docs editor", () => {
  for (const [markdown, blocks] of FULL_DIALECT) {
    test(`${JSON.stringify(markdown)} becomes ${blocks.map(([type]) => type).join(", ")}`, async () => {
      expect(await typed(docsEditor(), markdown)).toEqual(blocks)
    })
  }

  for (const [markdown, mark] of INLINE) {
    test(`${JSON.stringify(markdown)} becomes a ${mark} mark`, async () => {
      const editor = docsEditor()
      await typeInto(editor, markdown)
      expect(firstMarks(editor)).toContain(mark)
    })
  }

  test("a typed link keeps its destination and renders as a styled link", async () => {
    const editor = docsEditor()
    await typeInto(editor, "[guide](/p/ENG/docs/1) ")
    const anchor = editor.view.dom.querySelector("a")
    expect(anchor?.getAttribute("href")).toBe("/p/ENG/docs/1")
    expect(anchor?.className).toBe("rich-link")
  })

  test("a link to a script URL stays text", async () => {
    const editor = docsEditor()
    await typeInto(editor, "[x](javascript:alert(1)) ")
    expect(editor.view.dom.querySelector("a")).toBeNull()
  })

  test("a task item typed after other bullets leaves them in their list", async () => {
    const editor = docsEditor()
    expect(await typed(editor, "- a\n[ ] b\nc")).toEqual([
      ["bulletList", "a"],
      ["taskList", "bc"],
    ])
  })
})

describe("typing Markdown in task, event and comment editors", () => {
  for (const [markdown, blocks] of FULL_DIALECT) {
    test(`${JSON.stringify(markdown)} becomes ${blocks.map(([type]) => type).join(", ")}`, async () => {
      expect(await typed(await renderTaskEditor(), markdown)).toEqual(blocks)
    })
  }

  for (const [markdown, mark] of INLINE) {
    test(`${JSON.stringify(markdown)} becomes a ${mark} mark`, async () => {
      const editor = await renderTaskEditor()
      await typeInto(editor, markdown)
      expect(firstMarks(editor)).toContain(mark)
    })
  }

  test("the editor uses the rich-text styles", async () => {
    expect((await renderTaskEditor()).view.dom.classList.contains("rich-text")).toBe(true)
  })
})

describe("typing Markdown in the chat composer", () => {
  const subset: Array<[string, string[]]> = [
    ["- one", ["bulletList", "one"]],
    ["1. first", ["orderedList", "first"]],
    ["[ ] open", ["taskList", "open"]],
    ["> quoted", ["blockquote", "quoted"]],
    ["``` ", ["codeBlock", ""]],
  ]
  for (const [markdown, block] of subset) {
    test(`${JSON.stringify(markdown)} becomes ${block[0]}`, async () => {
      const editor = await renderComposer()
      await typeInto(editor, markdown)
      expect(blocksOf(editor)[0]).toEqual(block)
    })
  }

  for (const [markdown, mark] of INLINE) {
    test(`${JSON.stringify(markdown)} becomes a ${mark} mark`, async () => {
      const editor = await renderComposer()
      await typeInto(editor, markdown)
      expect(firstMarks(editor)).toContain(mark)
    })
  }

  test("headings and dividers stay text in quick messages", async () => {
    const editor = await renderComposer()
    await typeInto(editor, "# not a heading")
    expect(blocksOf(editor)).toEqual([["paragraph", "# not a heading"]])
    editor.commands.clearContent()
    await typeInto(editor, "---")
    expect(blocksOf(editor)).toEqual([["paragraph", "---"]])
  })

  test("Shift+Enter starts a new list item instead of sending", async () => {
    const editor = await renderComposer()
    await typeInto(editor, "- a")
    act(() => void editor.commands.keyboardShortcut("Shift-Enter"))
    await typeInto(editor, "b")
    expect(blocksOf(editor)[0]).toEqual(["bulletList", "ab"])
    expect(editor.getJSON().content?.[0]?.content).toHaveLength(2)
  })
})

describe("following links in an editor", () => {
  test("read-only, a click follows the link: app links in the app, sites in a new tab", () => {
    const visited: string[] = []
    const editor = withLinks(false, (path) => visited.push(path))
    expect(click(editor, "app").defaultPrevented).toBe(true)
    expect(visited).toEqual(["/p/ENG"])
    click(editor, "site")
    expect(opened).toEqual([["https://example.com/x", "_blank", "noopener,noreferrer"]])
  })

  test("while editing, a click places the caret and Ctrl-click follows the link", () => {
    const visited: string[] = []
    const editor = withLinks(true, (path) => visited.push(path))
    expect(click(editor, "app").defaultPrevented).toBe(false)
    expect(click(editor, "site").defaultPrevented).toBe(false)
    expect(visited).toEqual([])
    expect(opened).toEqual([])
    click(editor, "site", { ctrlKey: true })
    expect(opened).toEqual([["https://example.com/x", "_blank", "noopener,noreferrer"]])
    click(editor, "app", { metaKey: true })
    expect(opened.at(-1)).toEqual(["/p/ENG", "_blank", "noopener"])
  })
})
