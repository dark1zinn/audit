import "../../../test/dom.ts"
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { Editor, type JSONContent } from "@tiptap/core"
import { TextSelection } from "@tiptap/pm/state"
import { act, cleanup, fireEvent } from "@testing-library/react"
import { serveApi } from "../../../test/api.ts"
import { blocksOf, editorOf, pasteInto } from "../../../test/editor.ts"
import { renderWithProviders } from "../../../test/render.tsx"
import {
  looksLikeMarkdown,
  markdownForPaste,
  selectionDoc,
  toMarkdown,
} from "./markdown-clipboard.ts"

// Dynamic: the Lingui macro mock in test/dom.ts must be installed before the import graph loads.
const { RichEditor } = await import("../task-panel/rich-editor.tsx")
const { baseExtensions } = await import("../docs/editor-extensions.ts")

const copied: string[] = []

/** Editors made outside React, torn down after each test so their DOM does not leak. */
const created: Editor[] = []

beforeEach(() => {
  serveApi(() => undefined)
  copied.length = 0
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: mock(async (value: string) => {
        copied.push(value)
      }),
    },
  })
})
afterEach(() => {
  cleanup()
  for (const editor of created.splice(0)) {
    editor.view.dom.parentElement?.remove()
    editor.destroy()
  }
})

const docsEditor = (content?: JSONContent) => {
  const element = document.createElement("div")
  document.body.append(element)
  const editor = new Editor({
    element,
    extensions: baseExtensions,
    ...(content === undefined ? {} : { content }),
  })
  created.push(editor)
  return editor
}

describe("what counts as Markdown on paste", () => {
  test("block and inline syntax does", () => {
    for (const text of [
      "# Title",
      "- item",
      "1. first",
      "- [ ] todo",
      "> quote",
      "```\ncode\n```",
      "| a | b |",
      "---",
      "some **bold** text",
      "a [link](https://example.com)",
      "~~old~~",
      "see [[Roadmap]]",
    ]) {
      expect([text, looksLikeMarkdown(text)]).toEqual([text, true])
    }
  })

  test("prose, URLs and maths do not", () => {
    for (const text of [
      "Just a sentence.",
      "https://example.com/a_b_c",
      "2 * 3 = 6",
      "snake_case_name and #hashtag",
    ]) {
      expect([text, looksLikeMarkdown(text)]).toEqual([text, false])
    }
  })

  test("images of other sites become links rather than vanish", () => {
    const doc = markdownForPaste("![diagram](https://example.com/d.png)")
    expect(doc?.content).toEqual([
      {
        type: "paragraph",
        content: [
          {
            type: "text",
            text: "diagram",
            marks: [{ type: "link", attrs: { href: "https://example.com/d.png" } }],
          },
        ],
      },
    ])
  })
})

describe("pasting Markdown", () => {
  test("Markdown text is inserted formatted in a task description", async () => {
    const view = await renderWithProviders(<RichEditor value={null} label="Description" />)
    const editor = editorOf(await view.findByRole("textbox", { name: "Description" }))
    const handled = pasteInto(editor, {
      "text/plain": "## Plan\n\n- **ship** it\n\n> careful\n\n- [ ] review\n",
    })
    expect(handled).toBe(true)
    expect(blocksOf(editor).slice(0, 4)).toEqual([
      ["heading", "Plan"],
      ["bulletList", "ship it"],
      ["blockquote", "careful"],
      ["taskList", "review"],
    ])
  })

  test("one inline line joins the paragraph at the caret", () => {
    const editor = docsEditor({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "Start: " }] }],
    })
    editor.commands.setTextSelection(8)
    expect(pasteInto(editor, { "text/plain": "a **bold** move" })).toBe(true)
    expect(blocksOf(editor)[0]).toEqual(["paragraph", "Start: a bold move"])
  })

  test("structured HTML keeps the rich paste, prose stays plain, code takes text as is", () => {
    const editor = docsEditor()
    expect(
      pasteInto(editor, { "text/plain": "# Title", "text/html": "<h1>Title</h1><p>x</p>" }),
    ).toBe(false)
    expect(pasteInto(editor, { "text/plain": "Just words." })).toBe(false)
    editor.commands.setContent({ type: "doc", content: [{ type: "codeBlock" }] })
    editor.commands.setTextSelection(1)
    expect(pasteInto(editor, { "text/plain": "# not a heading" })).toBe(false)
  })

  test("Markdown copied from a code editor (unstructured HTML) is still converted", () => {
    const editor = docsEditor()
    const handled = pasteInto(editor, {
      "text/plain": "# Notes",
      "text/html": '<meta charset="utf-8"><div style="color: #ccc"><span># Notes</span></div>',
    })
    expect(handled).toBe(true)
    expect(blocksOf(editor)[0]).toEqual(["heading", "Notes"])
  })
})

describe("copying as Markdown", () => {
  const sample: JSONContent = {
    type: "doc",
    content: [
      { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Plan" }] },
      {
        type: "bulletList",
        content: [
          {
            type: "listItem",
            content: [{ type: "paragraph", content: [{ type: "text", text: "first" }] }],
          },
          {
            type: "listItem",
            content: [{ type: "paragraph", content: [{ type: "text", text: "second" }] }],
          },
        ],
      },
    ],
  }

  test("an empty selection copies the whole document", () => {
    const editor = docsEditor(sample)
    expect(toMarkdown(selectionDoc(editor.state))).toBe("## Plan\n\n- first\n- second\n")
  })

  test("a selection across list items keeps them in their list", () => {
    const editor = docsEditor(sample)
    const { doc } = editor.state
    let first = 0
    let second = 0
    doc.descendants((node, pos) => {
      if (node.text === "first") first = pos
      if (node.text === "second") second = pos
    })
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(doc, first + 2, second + 3)),
    )
    expect(toMarkdown(selectionDoc(editor.state))).toBe("- rst\n- sec\n")
  })

  test("text inside one block copies as that text", () => {
    const editor = docsEditor(sample)
    editor.commands.setTextSelection({ from: 2, to: 4 })
    expect(toMarkdown(selectionDoc(editor.state))).toBe("la\n")
  })

  test("the toolbar button copies the editor's content as Markdown", async () => {
    const view = await renderWithProviders(
      <RichEditor value={sample as Record<string, unknown>} label="Description" />,
    )
    const button = await view.findByRole("button", { name: "Copy as Markdown" })
    await act(async () => void fireEvent.click(button))
    expect(copied).toEqual(["## Plan\n\n- first\n- second\n"])
  })
})
