import "../../../test/dom.ts"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Editor, type AnyExtension, type JSONContent } from "@tiptap/core"
import { Collaboration } from "@tiptap/extension-collaboration"
import { EditorContent, useEditor } from "@tiptap/react"
import { NodeSelection } from "@tiptap/pm/state"
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react"
import * as Y from "yjs"
import type { JsonNode } from "@audit/editor/json"
import { jsonToYdoc, ydocToJson } from "@audit/editor/ydoc"
import { serveApi } from "../../../test/api.ts"
import { typeInto } from "../../../test/editor.ts"
import { renderWithProviders } from "../../../test/render.tsx"

// Dynamic: the Lingui macro mock in test/dom.ts must be installed before the import graph loads.
const { baseExtensions } = await import("../docs/editor-extensions.ts")
const { LivePreview, livePreviewKey } = await import("./live-preview.ts")

type Marks = JsonNode["marks"]
const doc = (...content: JsonNode[]): JsonNode => ({ type: "doc", content })
const paragraph = (...content: JsonNode[]): JsonNode => ({ type: "paragraph", content })
const text = (value: string, marks?: Marks): JsonNode => ({
  type: "text",
  text: value,
  ...(marks === undefined ? {} : { marks }),
})
const heading = (level: number, value: string): JsonNode => ({
  type: "heading",
  attrs: { level },
  content: [text(value)],
})
const wikilink = (attrs: Record<string, unknown>): JsonNode => ({
  type: "wikilink",
  attrs: { targetType: "doc", targetId: null, anchor: null, alias: null, title: "", ...attrs },
})
const link = (href: string) => [{ type: "link", attrs: { href } }]
const withId = (node: JsonNode, id: string): JsonNode => ({ ...node, attrs: { ...node.attrs, id } })

const created: Editor[] = []
beforeEach(() => serveApi(() => undefined))
afterEach(() => {
  cleanup()
  for (const editor of created.splice(0)) {
    editor.view.dom.parentElement?.remove()
    editor.destroy()
  }
})

/** Link targets' current titles, as the collab editor loads them (`null`: hidden from the viewer). */
const TITLES: Readonly<Record<string, string | null>> = {
  d1: "Roadmap",
  d2: "Other",
  u1: "ana",
  renamed: "New name",
  hidden: null,
}
const loadTitle = async (id: string) => TITLES[id] ?? null
const docsPreview = LivePreview.configure({ loadTitle })

/** The docs editor as the collab editor builds it (React node views, live preview after links). */
const mount = async (content: JsonNode, editable = true, preview: AnyExtension = docsPreview) => {
  let editor: Editor | null = null
  const Harness = () => {
    const instance = useEditor({
      extensions: [...baseExtensions, preview],
      content: content as JSONContent,
      editable,
      immediatelyRender: false,
    })
    editor = instance
    return instance === null ? null : <EditorContent editor={instance} />
  }
  const view = await renderWithProviders(<Harness />)
  const ready = await waitFor(() => {
    if (editor === null) throw new Error("no editor yet")
    return editor
  })
  return { view, editor: ready }
}

const focus = (editor: Editor) =>
  act(() => {
    editor.view.dom.dispatchEvent(new FocusEvent("focus"))
  })
const blur = (editor: Editor) =>
  act(() => {
    editor.view.dom.dispatchEvent(new FocusEvent("blur"))
  })
const caret = (editor: Editor, pos: number) =>
  act(() => {
    editor.commands.setTextSelection(pos)
  })
const KEY_CODES: Readonly<Record<string, number>> = {
  Backspace: 8,
  Enter: 13,
  ArrowLeft: 37,
  ArrowRight: 39,
  Delete: 46,
}
/** A key pressed in the editor; whether something handled it. */
const press = (editor: Editor, key: string, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", {
    key,
    keyCode: KEY_CODES[key] ?? 0,
    ...init,
    bubbles: true,
    cancelable: true,
  })
  act(() => {
    editor.view.dom.dispatchEvent(event)
  })
  return event.defaultPrevented
}

/**
 * What a top-level block shows, revealed syntax included and what live preview hides left out (the
 * test DOM does not load the stylesheet that hides it).
 */
const shown = (editor: Editor, index = 0) => {
  const block = editor.view.dom.children[index]?.cloneNode(true)
  if (!(block instanceof Element)) return ""
  for (const hidden of block.querySelectorAll(".live-source-hidden")) hidden.remove()
  return block.textContent ?? ""
}
const revealed = (editor: Editor) =>
  [...editor.view.dom.querySelectorAll(".live-syntax")].map((element) => element.textContent)

const blockJson = (editor: Editor, index = 0): JSONContent | undefined =>
  (editor.getJSON() as JSONContent).content?.[index]
/** The marks on the text node holding `value` in the first block. */
const marksOn = (editor: Editor, value: string) =>
  (blockJson(editor)?.content ?? [])
    .find((node) => node.text?.includes(value) === true)
    ?.marks?.map((mark) => mark.type)

const field = async (
  view: { findByRole: (role: string, options: object) => Promise<HTMLElement> },
  name: string,
) => {
  const input = (await view.findByRole("textbox", { name })) as HTMLInputElement
  await waitFor(() => expect(document.activeElement).toBe(input))
  return input
}

describe("revealing syntax on the caret's line", () => {
  test("only the block holding the caret shows its syntax, and only while focused", async () => {
    const { editor } = await mount(
      doc(paragraph(text("bold", [{ type: "bold" }]), text(" tail")), heading(2, "Title")),
    )
    caret(editor, 3)
    expect(revealed(editor)).toEqual([])

    await focus(editor)
    expect(shown(editor, 0)).toBe("**bold** tail")
    expect(shown(editor, 1)).toBe("Title")

    // Inside "Title" (the docs editor keeps an empty paragraph at the end).
    caret(editor, 14)
    expect(shown(editor, 0)).toBe("bold tail")
    expect(shown(editor, 1)).toBe("## Title")

    await blur(editor)
    expect(revealed(editor)).toEqual([])
    expect(shown(editor, 1)).toBe("Title")
  })

  test("each kind of syntax is shown as Markdown", async () => {
    const cases: Array<[JsonNode, string]> = [
      [paragraph(text("b", [{ type: "bold" }])), "**b**"],
      [paragraph(text("i", [{ type: "italic" }])), "*i*"],
      [paragraph(text("s", [{ type: "strike" }])), "~~s~~"],
      [paragraph(text("h", [{ type: "highlight" }])), "==h=="],
      [paragraph(text("u", [{ type: "underline" }])), "<u>u</u>"],
      [paragraph(text("c", [{ type: "code" }])), "`c`"],
      [paragraph(text("site", link("https://example.com"))), "[site](https://example.com)"],
      [paragraph(text("x", [{ type: "bold" }, { type: "italic" }])), "***x***"],
      [heading(3, "Deep"), "### Deep"],
      [{ type: "blockquote", content: [paragraph(text("quoted"))] }, "> quoted"],
      [{ type: "blockquote", content: [heading(1, "Quoted title")] }, "> # Quoted title"],
      [paragraph(wikilink({ title: "Roadmap", targetId: "d1" })), "[[Roadmap]]"],
      [
        paragraph(wikilink({ title: "Roadmap", targetId: "d1", anchor: "^b1", alias: "plan" })),
        "[[Roadmap#^b1|plan]]",
      ],
      [paragraph(wikilink({ title: "ana", targetType: "user", targetId: "u1" })), "[[@ana]]"],
      [paragraph({ type: "mathInline", attrs: { latex: "x" } }), "$x$"],
    ]
    for (const [block, expected] of cases) {
      const { editor } = await mount(doc(block))
      await focus(editor)
      caret(editor, 2)
      // Formulas render through KaTeX: compare the syntax around them. A wikilink's source shows
      // once its target's title has loaded.
      await waitFor(() =>
        expect(
          block.content?.[0]?.type === "mathInline" ? revealed(editor).join("x") : shown(editor),
        ).toBe(expected),
      )
      cleanup()
    }
  })

  test("a read-only editor never shows syntax", async () => {
    const { editor } = await mount(doc(heading(1, "Read")), false)
    await focus(editor)
    caret(editor, 2)
    expect(revealed(editor)).toEqual([])
  })
})

describe("editing revealed syntax", () => {
  test("Backspace after a closing ** or Delete before an opening * removes the formatting", async () => {
    const { editor } = await mount(
      doc(
        paragraph(
          text("a "),
          text("bold", [{ type: "bold" }]),
          text(" "),
          text("it", [{ type: "italic" }]),
        ),
      ),
    )
    await focus(editor)
    // After "bold": the caret is inside the bold text, before the closing `**`.
    caret(editor, 7)
    expect(press(editor, "ArrowRight")).toBe(true)
    expect(press(editor, "Backspace")).toBe(true)
    expect(marksOn(editor, "bold")).toBeUndefined()
    expect(shown(editor)).toBe("a bold *it*")

    // Before "it": the caret is outside the italic text, before the opening `*`.
    caret(editor, 8)
    expect(shown(editor)).toBe("a bold *it*")
    expect(press(editor, "Delete")).toBe(true)
    expect(marksOn(editor, "it")).toBeUndefined()
  })

  test("the arrow keys step over a marker, so typing lands inside or outside the mark", async () => {
    const { editor } = await mount(doc(paragraph(text("bold", [{ type: "bold" }]), text(" end"))))
    await focus(editor)
    caret(editor, 5)
    // `bold|** end`: typing continues the bold text.
    await typeInto(editor, "x")
    expect(marksOn(editor, "boldx")).toEqual(["bold"])
    // ArrowRight crosses the `**`: `boldx**| end`, typing is plain.
    expect(press(editor, "ArrowRight")).toBe(true)
    await typeInto(editor, "y")
    expect(marksOn(editor, "y")).toBeUndefined()
    expect(editor.getText()).toBe("boldxy end")
    // Back across it, then Backspace deletes text, not syntax.
    caret(editor, 6)
    expect(press(editor, "ArrowRight")).toBe(true)
    expect(press(editor, "ArrowLeft")).toBe(true)
    await typeInto(editor, "z")
    expect(marksOn(editor, "boldxz")).toEqual(["bold"])
    press(editor, "Backspace")
    expect(marksOn(editor, "boldxz")).toEqual(["bold"])
  })

  test("Backspace at a heading's start drops one #, then the heading; in a quote it leaves the quote", async () => {
    const { editor } = await mount(
      doc(heading(2, "Title"), { type: "blockquote", content: [paragraph(text("quoted"))] }),
    )
    await focus(editor)
    caret(editor, 1)
    expect(press(editor, "Backspace")).toBe(true)
    expect(blockJson(editor)).toMatchObject({ type: "heading", attrs: { level: 1 } })
    expect(shown(editor)).toBe("# Title")
    expect(press(editor, "Backspace")).toBe(true)
    expect(blockJson(editor)?.type).toBe("paragraph")
    expect(shown(editor)).toBe("Title")

    caret(editor, 9)
    expect(shown(editor, 1)).toBe("> quoted")
    expect(press(editor, "Backspace")).toBe(true)
    expect(editor.getJSON().content?.map((block) => block.type)).not.toContain("blockquote")
    expect(shown(editor, 1)).toBe("quoted")
  })

  test("a link's destination opens as a field: editing changes the href, unsafe is refused, empty unlinks", async () => {
    const { view, editor } = await mount(
      doc(paragraph(text("site", link("https://example.com")), text(" after"))),
    )
    await focus(editor)
    // `[site|](https://example.com)`: the caret ends the link text (typing would extend it), so
    // ArrowRight steps into the destination, at its start.
    caret(editor, 5)
    expect(press(editor, "ArrowRight")).toBe(true)
    const input = await field(view, "Link address")
    expect(input.value).toBe("https://example.com")
    expect(input.selectionStart).toBe(0)

    fireEvent.input(input, { target: { value: "javascript:alert(1)" } })
    fireEvent.keyDown(input, { key: "Enter" })
    expect(input.getAttribute("aria-invalid")).toBe("true")
    expect(input.isConnected).toBe(true)

    fireEvent.input(input, { target: { value: "https://audit.example/x" } })
    fireEvent.keyDown(input, { key: "Enter" })
    expect(blockJson(editor)?.content?.[0]?.marks).toEqual([
      expect.objectContaining({
        type: "link",
        attrs: expect.objectContaining({ href: "https://audit.example/x" }),
      }),
    ])
    expect(shown(editor)).toBe("[site](https://audit.example/x) after")
    expect(view.queryByRole("textbox", { name: "Link address" })).toBeNull()
    // Enter leaves the caret after the `)`: typing there is plain text.
    await typeInto(editor, "!")
    expect(marksOn(editor, "!")).toBeUndefined()

    // Back at the link's end, outside it as after Enter: ArrowLeft enters the destination at its
    // end; ArrowLeft at its start leaves it into the link text, so typing extends the link.
    caret(editor, 5)
    act(() => {
      editor.view.dispatch(editor.state.tr.setStoredMarks([]))
    })
    expect(press(editor, "ArrowLeft")).toBe(true)
    const again = await field(view, "Link address")
    expect(again.selectionStart).toBe(again.value.length)
    again.setSelectionRange(0, 0)
    fireEvent.keyDown(again, { key: "ArrowLeft" })
    await waitFor(() => expect(view.queryByRole("textbox", { name: "Link address" })).toBeNull())
    await typeInto(editor, "s")
    expect(marksOn(editor, "sites")).toEqual(["link"])

    // An emptied destination removes the link.
    caret(editor, 6)
    expect(press(editor, "ArrowRight")).toBe(true)
    const last = await field(view, "Link address")
    fireEvent.input(last, { target: { value: "" } })
    fireEvent.keyDown(last, { key: "Enter" })
    expect(marksOn(editor, "sites")).toBeUndefined()
  })

  test("a wikilink opens as a source field: an alias keeps the target, a new title is unresolved", async () => {
    const { view, editor } = await mount(
      doc(paragraph(text("see "), wikilink({ title: "Roadmap", targetId: "d1" }), text(" now"))),
    )
    await focus(editor)
    // `see |[[Roadmap]]`: once the title has loaded, the source replaces the chip and ArrowRight
    // steps into it.
    caret(editor, 5)
    await waitFor(() => expect(shown(editor)).toBe("see [[Roadmap]] now"))
    expect(press(editor, "ArrowRight")).toBe(true)
    const input = await field(view, "Link source")
    expect(input.value).toBe("Roadmap")
    expect(input.selectionStart).toBe(0)
    fireEvent.input(input, { target: { value: "Roadmap#^b1|the plan" } })
    fireEvent.keyDown(input, { key: "Enter" })
    expect(blockJson(editor)?.content?.[1]?.attrs).toMatchObject({
      targetType: "doc",
      targetId: "d1",
      title: "Roadmap",
      anchor: "^b1",
      alias: "the plan",
    })
    expect(shown(editor)).toBe("see [[Roadmap#^b1|the plan]] now")
    // Enter leaves the caret after the link.
    expect(editor.state.selection.head).toBe(6)

    expect(press(editor, "ArrowLeft")).toBe(true)
    const again = await field(view, "Link source")
    expect(again.selectionStart).toBe(again.value.length)
    fireEvent.input(again, { target: { value: "Other" } })
    fireEvent.keyDown(again, { key: "ArrowRight" })
    expect(blockJson(editor)?.content?.[1]?.attrs).toMatchObject({
      targetId: null,
      title: "Other",
      anchor: null,
      alias: null,
    })

    // Escape cancels; clearing the source removes the link.
    expect(press(editor, "ArrowLeft")).toBe(true)
    const cancelled = await field(view, "Link source")
    fireEvent.input(cancelled, { target: { value: "Changed" } })
    fireEvent.keyDown(cancelled, { key: "Escape" })
    expect(blockJson(editor)?.content?.[1]?.attrs?.["title"]).toBe("Other")
    expect(press(editor, "ArrowLeft")).toBe(true)
    const cleared = await field(view, "Link source")
    fireEvent.input(cleared, { target: { value: "" } })
    fireEvent.keyDown(cleared, { key: "Enter" })
    expect(editor.getText()).toBe("see  now")
  })

  test("a formula shows its $…$; ArrowRight selects it and Enter opens its TeX", async () => {
    const { view, editor } = await mount(
      doc(paragraph(text("a "), { type: "mathInline", attrs: { latex: "x^2" } })),
    )
    await focus(editor)
    caret(editor, 3)
    expect(revealed(editor)).toEqual(["$", "$"])
    expect(press(editor, "ArrowRight")).toBe(true)
    expect(editor.state.selection).toBeInstanceOf(NodeSelection)
    expect(press(editor, "Enter")).toBe(true)
    const source = (await view.findByRole("textbox", { name: "Formula (TeX)" })) as HTMLInputElement
    fireEvent.input(source, { target: { value: "y" } })
    fireEvent.keyDown(source, { key: "Enter" })
    expect(blockJson(editor)?.content?.[1]?.attrs?.["latex"]).toBe("y")
  })

  test("a wikilink's source names the target's current title; a hidden target keeps its chip", async () => {
    const { view, editor } = await mount(
      doc(
        paragraph(
          wikilink({ title: "Old name", targetId: "renamed" }),
          text(" "),
          wikilink({ title: "Secret plan", targetId: "hidden" }),
        ),
      ),
    )
    await focus(editor)
    caret(editor, 2)
    // The stored title is only the last known one; the hidden target's title is never shown.
    await waitFor(() => expect(revealed(editor)).toEqual(["[[New name", "]]", "[[", "]]"]))
    expect(editor.view.dom.textContent).not.toContain("Secret plan")
    expect(editor.view.dom.textContent).not.toContain("Old name")

    // Editing the renamed link's alias keeps its target.
    caret(editor, 1)
    expect(press(editor, "ArrowRight")).toBe(true)
    const source = await field(view, "Link source")
    expect(source.value).toBe("New name")
    fireEvent.input(source, { target: { value: "New name|n" } })
    fireEvent.keyDown(source, { key: "Enter" })
    expect(blockJson(editor)?.content?.[0]?.attrs).toMatchObject({
      targetId: "renamed",
      alias: "n",
    })

    // The hidden one is stepped over whole: no source opens.
    caret(editor, 3)
    press(editor, "ArrowRight")
    expect(view.queryByRole("textbox", { name: "Link source" })).toBeNull()
    expect(livePreviewKey.getState(editor.state)?.editing).toBeNull()
  })

  test("keys pressed while an input method composes are left alone", async () => {
    const { editor } = await mount(doc(paragraph(text("bold", [{ type: "bold" }]), text(" end"))))
    await focus(editor)
    caret(editor, 5)
    // What a browser sends for arrow and delete keys during a composition.
    const composing = { isComposing: true, keyCode: 229 }
    expect(press(editor, "ArrowRight", composing)).toBe(false)
    expect(press(editor, "Backspace", composing)).toBe(false)
    expect(editor.state.storedMarks).toBeNull()
    expect(marksOn(editor, "bold")).toEqual(["bold"])
  })

  test("clicking a link's destination or a wikilink's brackets opens its source field", async () => {
    const { view, editor } = await mount(
      doc(
        paragraph(
          text("site", link("https://example.com")),
          text(" "),
          wikilink({ title: "Roadmap", targetId: "d1" }),
        ),
      ),
    )
    await focus(editor)
    caret(editor, 2)
    await waitFor(() => expect(shown(editor)).toBe("[site](https://example.com) [[Roadmap]]"))
    const url = [...editor.view.dom.querySelectorAll(".live-syntax-action")].find(
      (element) => element.textContent === "https://example.com",
    )
    fireEvent.click(url as HTMLElement)
    const address = await field(view, "Link address")
    expect(address.selectionStart).toBe(address.value.length)
    fireEvent.keyDown(address, { key: "Escape" })

    const brackets = editor.view.dom.querySelector('[data-live-syntax="atomClose"]')
    expect(brackets?.textContent).toBe("]]")
    fireEvent.click(brackets as HTMLElement)
    expect((await field(view, "Link source")).value).toBe("Roadmap")
  })
})

/** A doc editor bound to `ydoc` as in the collab editor (without a caret provider). */
const collabEditor = (ydoc: Y.Doc) => {
  const element = document.createElement("div")
  document.body.append(element)
  const editor = new Editor({
    element,
    extensions: [
      ...baseExtensions.map((extension) =>
        extension.name === "blockId" ? extension.configure({ updateDocument: true }) : extension,
      ),
      Collaboration.configure({ document: ydoc, field: "default" }),
      LivePreview,
    ],
  })
  created.push(editor)
  return editor
}

describe("heading links in the source", () => {
  test("show the heading's text, and a heading named by its text is stored by its id", async () => {
    const asked: string[] = []
    const preview = LivePreview.configure({
      docId: "self",
      loadTitle,
      loadAnchors: async (docId) => {
        asked.push(docId)
        return [
          { anchorId: "h9", kind: "heading", text: "Plan B", position: 0 },
          { anchorId: "h10", kind: "heading", text: "Next steps", position: 1 },
          { anchorId: "b1", kind: "block", text: "a block", position: 2 },
        ]
      },
    })
    const { view, editor } = await mount(
      doc(
        withId(heading(2, "Goals"), "h1"),
        paragraph(
          wikilink({ title: "", anchor: "h1" }),
          text(" "),
          wikilink({ title: "Other", targetId: "d2", anchor: "h9" }),
        ),
      ),
      true,
      preview,
    )
    await focus(editor)
    caret(editor, editor.state.doc.child(0).nodeSize + 2)
    // The other doc's headings load once the link is revealed.
    await waitFor(() => expect(shown(editor, 1)).toBe("[[#Goals]] [[Other#Plan B]]"))
    expect(asked).toEqual(["d2"])

    // Same doc: renaming only the alias keeps the stored heading id.
    caret(editor, editor.state.doc.child(0).nodeSize + 1)
    expect(press(editor, "ArrowRight")).toBe(true)
    const own = await field(view, "Link source")
    expect(own.value).toBe("#Goals")
    fireEvent.input(own, { target: { value: "#Goals|our goals" } })
    fireEvent.keyDown(own, { key: "Enter" })
    expect(blockJson(editor, 1)?.content?.[0]?.attrs).toMatchObject({
      anchor: "h1",
      alias: "our goals",
    })

    // Other doc: another heading by its text (any case) is stored by its id.
    caret(editor, editor.state.doc.child(0).nodeSize + 3)
    expect(press(editor, "ArrowRight")).toBe(true)
    const other = await field(view, "Link source")
    expect(other.value).toBe("Other#Plan B")
    fireEvent.input(other, { target: { value: "Other#next STEPS" } })
    fireEvent.keyDown(other, { key: "Enter" })
    expect(blockJson(editor, 1)?.content?.[2]?.attrs).toMatchObject({
      targetId: "d2",
      anchor: "h10",
    })
    await waitFor(() => expect(shown(editor, 1)).toBe("[[#Goals|our goals]] [[Other#Next steps]]"))
  })
})

describe("live preview with a second client", () => {
  test("revealing writes nothing; editing syntax syncs to the other client and undoes", async () => {
    // Blocks without ids yet: the first edit also gives them ids, outside the undo history.
    const initial = doc(
      heading(2, "Plan"),
      paragraph(
        text("bold", [{ type: "bold" }]),
        text(" and "),
        text("site", link("https://example.com")),
      ),
    )
    const mine = jsonToYdoc(initial)
    const theirs = new Y.Doc()
    Y.applyUpdate(theirs, Y.encodeStateAsUpdate(mine))
    let sent = 0
    mine.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin === "remote") return
      sent += 1
      Y.applyUpdate(theirs, update, "remote")
    })
    theirs.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== "remote") Y.applyUpdate(mine, update, "remote")
    })
    const editor = collabEditor(mine)
    const other = collabEditor(theirs)
    act(() => {
      other.commands.setTextSelection(3)
    })
    // Loading may normalise the doc (a trailing paragraph); only what follows counts.
    sent = 0

    await focus(editor)
    caret(editor, 3)
    expect(shown(editor, 0)).toBe("## Plan")
    const second = editor.state.doc.child(0).nodeSize + 1
    caret(editor, second + 4)
    expect(shown(editor, 1)).toBe("**bold** and [site](https://example.com)")
    press(editor, "ArrowRight")
    press(editor, "ArrowLeft")
    // The link's destination field opens and is cancelled.
    caret(editor, second + "bold and site".length)
    press(editor, "ArrowRight")
    await waitFor(() => expect(document.activeElement?.tagName).toBe("INPUT"))
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Escape" })
    expect(sent).toBe(0)
    expect(ydocToJson(theirs)).toEqual(ydocToJson(mine))
    expect(revealed(other)).toEqual([])

    // Removing the `**` is an ordinary edit: the other client sees plain text, its caret stays.
    caret(editor, second + 4)
    press(editor, "ArrowRight")
    expect(press(editor, "Backspace")).toBe(true)
    expect(sent).toBeGreaterThan(0)
    expect(other.getJSON().content?.[1]?.content?.[0]?.marks).toBeUndefined()
    expect(other.state.selection.head).toBe(3)
    // The ids follow the edit in a change of their own.
    await act(() => Promise.resolve())
    expect(other.getJSON().content?.[1]?.attrs?.["id"]).toMatch(/^[a-z0-9]{6}$/)

    act(() => {
      editor.commands.undo()
    })
    expect(other.getJSON().content?.[1]?.content?.[0]?.marks).toEqual([{ type: "bold" }])
    expect(other.getJSON().content?.[1]?.attrs?.["id"]).toMatch(/^[a-z0-9]{6}$/)
  })
})
