import "../../../test/dom.ts"
import { describe, expect, test } from "bun:test"
import { Editor } from "@tiptap/core"
import { Collaboration } from "@tiptap/extension-collaboration"
import { StarterKit } from "@tiptap/starter-kit"
import * as Y from "yjs"
import { anchorFor, CommentHighlight, type AnchorRange } from "./comments-anchor.ts"

/** A live editor bound to its own Y.Doc, highlighting whatever `anchors` holds. */
const makeEditor = (text: string) => {
  const ydoc = new Y.Doc()
  const anchors: Array<AnchorRange> = []
  const editor = new Editor({
    element: document.createElement("div"),
    extensions: [
      StarterKit.configure({ undoRedo: false }),
      Collaboration.configure({ document: ydoc, field: "default" }),
      CommentHighlight.configure({ getAnchors: () => anchors }),
    ],
  })
  editor.commands.setContent(`<p>${text}</p>`)
  return { editor, ydoc, anchors }
}

/** Document positions of `word` in the first paragraph. */
const rangeOf = (editor: Editor, word: string) => {
  const from = editor.state.doc.textContent.indexOf(word) + 1
  return { from, to: from + word.length }
}

/** Comment ids and the text each highlight covers, as rendered. */
const highlights = (editor: Editor) =>
  [...editor.view.dom.querySelectorAll<HTMLElement>("[data-comment-id]")].map((mark) => [
    mark.dataset.commentId,
    mark.textContent,
  ])

/** Re-renders decorations after `anchors` changed outside the editor. */
const refresh = (editor: Editor) => editor.view.dispatch(editor.state.tr)

const comment = (editor: Editor, anchors: Array<AnchorRange>, id: string, word: string) => {
  const { from, to } = rangeOf(editor, word)
  const anchor = anchorFor(editor, from, to)
  if (anchor === null) throw new Error("no sync plugin")
  anchors.push({ id, ...anchor })
  refresh(editor)
}

describe("comment anchors", () => {
  test("a comment highlights the text it was made on", () => {
    const { editor, anchors } = makeEditor("Hello brave new world")
    comment(editor, anchors, "c1", "brave")
    expect(highlights(editor)).toEqual([["c1", "brave"]])
    editor.destroy()
  })

  test("the anchor follows its text when text is typed before it", () => {
    const { editor, anchors } = makeEditor("Hello brave new world")
    comment(editor, anchors, "c1", "brave")
    editor.commands.insertContentAt(1, "Oh, ")
    expect(editor.state.doc.textContent).toBe("Oh, Hello brave new world")
    refresh(editor)
    expect(highlights(editor)).toEqual([["c1", "brave"]])
    editor.destroy()
  })

  test("the highlight moves in the same render as a local edit before it", () => {
    const { editor, anchors } = makeEditor("Hello brave new world")
    comment(editor, anchors, "c1", "brave")
    editor.commands.insertContentAt(1, "Oh, ")
    expect(highlights(editor)).toEqual([["c1", "brave"]])
    editor.destroy()
  })

  test("text typed at either edge of the range is placed as the shared document places it", () => {
    const { editor, anchors } = makeEditor("Hello brave new world")
    comment(editor, anchors, "c1", "brave")
    const { from, to } = rangeOf(editor, "brave")
    editor.commands.insertContentAt(to, "st")
    editor.commands.insertContentAt(from, "so ")
    const shown = highlights(editor)
    refresh(editor)
    expect(shown).toEqual(highlights(editor))
    expect(shown).toEqual([["c1", "so brave"]])
    editor.destroy()
  })

  test("the highlight follows a collaborator's edit synced from another replica", () => {
    const { editor, ydoc, anchors } = makeEditor("Hello brave new world")
    comment(editor, anchors, "c1", "new")
    const remote = new Y.Doc()
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(ydoc))
    const paragraph = remote.getXmlFragment("default").get(0) as Y.XmlElement
    ;(paragraph.get(0) as Y.XmlText).insert(0, "Well. ")
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(remote, Y.encodeStateVector(ydoc)))
    expect(editor.state.doc.textContent).toBe("Well. Hello brave new world")
    expect(highlights(editor)).toEqual([["c1", "new"]])
    editor.destroy()
  })

  test("several comments highlight independently", () => {
    const { editor, anchors } = makeEditor("Hello brave new world")
    comment(editor, anchors, "c1", "Hello")
    comment(editor, anchors, "c2", "world")
    expect(highlights(editor)).toEqual([
      ["c1", "Hello"],
      ["c2", "world"],
    ])
    editor.destroy()
  })

  test("once its text is deleted, a comment no longer highlights anything", () => {
    const { editor, anchors } = makeEditor("Hello brave new world")
    comment(editor, anchors, "c1", "brave")
    const { from, to } = rangeOf(editor, "brave ")
    editor.commands.deleteRange({ from, to })
    expect(editor.state.doc.textContent).toBe("Hello new world")
    refresh(editor)
    expect(highlights(editor)).toEqual([])
    editor.destroy()
  })

  test("an editor that is not bound to a shared document cannot anchor comments", () => {
    const editor = new Editor({
      element: document.createElement("div"),
      extensions: [StarterKit],
      content: "<p>Hello</p>",
    })
    expect(anchorFor(editor, 1, 3)).toBeNull()
    editor.destroy()
  })
})
