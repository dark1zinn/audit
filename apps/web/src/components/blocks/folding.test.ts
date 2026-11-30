import "../../../test/dom.ts"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Editor, type JSONContent } from "@tiptap/core"
import { act, within } from "@testing-library/react"

// Dynamic: the Lingui macro mock in test/dom.ts must be installed before the import graph loads.
const { baseExtensions } = await import("../docs/editor-extensions.ts")
const { Folding, readFolds } = await import("./folding.ts")

const text = (value: string) => [{ type: "text", text: value }]
const heading = (level: number, value: string, id: string | null = null): JSONContent => ({
  type: "heading",
  attrs: { level, id },
  content: text(value),
})
const paragraph = (value: string): JSONContent => ({ type: "paragraph", content: text(value) })
const callout = (folded: boolean, value: string): JSONContent => ({
  type: "callout",
  attrs: { type: "note", title: "Details", foldable: true, folded, id: "c1" },
  content: [paragraph(value)],
})

const DOC: JSONContent = {
  type: "doc",
  content: [
    heading(1, "Plan", "h-plan"),
    paragraph("intro"),
    heading(2, "Risks", "h-risks"),
    paragraph("risk one"),
    callout(true, "hidden by default"),
    heading(2, "Budget", "h-budget"),
    paragraph("money"),
  ],
}

const KEY = "audit.folds.user-a.doc-1"
const created: Editor[] = []
beforeEach(() => localStorage.clear())
afterEach(() => {
  for (const editor of created.splice(0)) {
    editor.view.dom.parentElement?.remove()
    editor.destroy()
  }
})

const open = (storageKey: string | null = KEY, editable = true) => {
  const element = document.createElement("div")
  document.body.append(element)
  const editor = new Editor({
    element,
    editable,
    extensions: [...baseExtensions, Folding.configure({ storageKey })],
    content: DOC,
  })
  created.push(editor)
  return editor
}

/** The texts of the top-level blocks not hidden by a fold (heading toggles are not blocks). */
const visible = (editor: Editor) =>
  [...editor.view.dom.children]
    .filter((element) => !element.classList.contains("fold-hidden"))
    .filter((element) => !element.classList.contains("fold-gutter"))
    .map((element) => element.textContent)

const toggle = (editor: Editor, label: string) => {
  const button = [...editor.view.dom.querySelectorAll<HTMLButtonElement>(".fold-toggle")].find(
    (candidate) => candidate.getAttribute("aria-label")?.endsWith(` ${label}`),
  )
  if (button === undefined) throw new Error(`no fold toggle for ${label}`)
  act(() => button.click())
  return button
}

const calloutFold = (editor: Editor) =>
  editor.view.dom.querySelector("aside[data-callout]")?.getAttribute("data-fold")

/** A caret position inside the paragraph reading `value`. */
const positionIn = (editor: Editor, value: string) => {
  let found = -1
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === "paragraph" && node.textContent === value) found = pos + 2
  })
  return found
}

/** Presses Ctrl+Shift+[ (fold) or Ctrl+Shift+] (unfold) on the editor, as off macOS. */
const pressFold = (editor: Editor, key: "[" | "]") =>
  editor.view.dom.dispatchEvent(
    new KeyboardEvent("keydown", {
      key,
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    }),
  )

describe("folding", () => {
  test("a folded heading hides its section up to the next heading of its level", () => {
    const editor = open()
    expect(visible(editor)).toHaveLength(7)
    toggle(editor, "Risks")
    expect(visible(editor)).toEqual(["Plan", "intro", "Risks", "Budget", "money"])
    toggle(editor, "Plan")
    expect(visible(editor)).toEqual(["Plan"])
    toggle(editor, "Plan")
    expect(visible(editor)).toEqual(["Plan", "intro", "Risks", "Budget", "money"])
  })

  test("a foldable callout starts at its stored default, and the reader's choice wins", () => {
    const editor = open()
    expect(calloutFold(editor)).toBe("closed")
    toggle(editor, "Details")
    expect(calloutFold(editor)).toBe("open")
    expect(editor.view.dom.querySelector(".fold-toggle[aria-expanded='true']")).not.toBeNull()
  })

  test("a heading's toggle sits outside it: the heading is named by its text alone", () => {
    const editor = open()
    const view = within(editor.view.dom)
    const risks = view.getByRole("heading", { name: "Risks", level: 2 })
    const button = view.getByRole("button", { name: "Fold Risks" })
    expect(risks.contains(button)).toBe(false)
    expect(button.nextElementSibling).toBe(risks)
    // A real button in the tab order, its state announced.
    expect(button.tabIndex).toBe(0)
    expect(button.getAttribute("aria-expanded")).toBe("true")
    // Inside a folded section, a heading's toggle goes with it.
    toggle(editor, "Plan")
    expect(view.queryByRole("button", { name: "Fold Risks" })).toBeNull()
    expect(view.getByRole("button", { name: "Unfold Plan" }).getAttribute("aria-expanded")).toBe(
      "false",
    )
  })

  test("fold state is the reader's own: saved per user and doc, never written to the document", () => {
    const editor = open()
    const before = JSON.stringify(editor.getJSON())
    let changes = 0
    editor.on("update", () => {
      changes += 1
    })
    toggle(editor, "Risks")
    toggle(editor, "Details")
    expect(JSON.stringify(editor.getJSON())).toBe(before)
    expect(changes).toBe(0)
    expect(readFolds(KEY)).toEqual({ "h-risks": true, c1: false })

    // The same reader reopening the doc gets their folds back; another reader does not.
    const again = open()
    expect(visible(again)).toEqual(["Plan", "intro", "Risks", "Budget", "money"])
    expect(calloutFold(again)).toBe("open")
    const other = open("audit.folds.user-b.doc-1")
    expect(visible(other)).toHaveLength(7)
    expect(calloutFold(other)).toBe("closed")
  })

  test("Ctrl+Shift+[ folds the section around the caret, keeping the caret visible; ] unfolds", () => {
    const editor = open()
    act(() => {
      // Inside "risk one".
      editor.commands.setTextSelection(positionIn(editor, "risk one"))
    })
    expect(editor.state.selection.$from.parent.textContent).toBe("risk one")
    act(() => {
      pressFold(editor, "[")
    })
    expect(visible(editor)).toEqual(["Plan", "intro", "Risks", "Budget", "money"])
    expect(editor.state.selection.$from.parent.textContent).toBe("Risks")
    // Folding again leaves it folded; only ] unfolds.
    act(() => {
      pressFold(editor, "[")
    })
    expect(visible(editor)).toEqual(["Plan", "intro", "Risks", "Budget", "money"])
    act(() => {
      pressFold(editor, "]")
    })
    expect(visible(editor)).toHaveLength(7)
  })

  test("Ctrl+Shift+[ inside a foldable callout folds the callout, not the section", () => {
    const editor = open(KEY)
    toggle(editor, "Details")
    act(() => {
      editor.commands.setTextSelection(positionIn(editor, "hidden by default"))
      pressFold(editor, "[")
    })
    expect(calloutFold(editor)).toBe("closed")
    expect(visible(editor)).toHaveLength(7)
  })

  test("reading mode (read-only) keeps the reader's folds and can still fold", () => {
    localStorage.setItem(KEY, JSON.stringify({ "h-budget": true }))
    const editor = open(KEY, false)
    expect(visible(editor)).toEqual([
      "Plan",
      "intro",
      "Risks",
      "risk one",
      "hidden by default",
      "Budget",
    ])
    toggle(editor, "Plan")
    expect(visible(editor)).toEqual(["Plan"])
    expect(readFolds(KEY)).toEqual({ "h-budget": true, "h-plan": true })
  })
})
