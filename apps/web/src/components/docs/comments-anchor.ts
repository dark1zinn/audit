import { Extension } from "@tiptap/core"
import type { Node as ProseMirrorNode } from "@tiptap/pm/model"
import { Plugin, PluginKey, type EditorState } from "@tiptap/pm/state"
import { Decoration, DecorationSet } from "@tiptap/pm/view"
import {
  absolutePositionToRelativePosition,
  relativePositionToAbsolutePosition,
  ySyncPluginKey,
} from "@tiptap/y-tiptap"
import type { Editor } from "@tiptap/core"
import * as Y from "yjs"

/**
 * A comment's anchor: two Yjs relative positions (base64), so the range follows edits made by any
 * collaborator. Stored as `{ from, to }` in the comment's `anchor` JSON.
 */
export interface AnchorRange {
  readonly id: string
  readonly from: string
  readonly to: string
}

const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))

const fromBase64 = (value: string) => Uint8Array.from(atob(value), (char) => char.charCodeAt(0))

/** Encodes the document range `[from, to)` as a comment anchor, or `null` before the sync plugin runs. */
export const anchorFor = (editor: Editor, from: number, to: number) => {
  const sync = ySyncPluginKey.getState(editor.state)
  if (sync === undefined) return null
  const { type, mapping } = sync.binding
  return {
    from: toBase64(
      Y.encodeRelativePosition(absolutePositionToRelativePosition(from, type, mapping)),
    ),
    to: toBase64(Y.encodeRelativePosition(absolutePositionToRelativePosition(to, type, mapping))),
  }
}

const pluginKey = new PluginKey<DecorationSet>("commentAnchors")

/**
 * Resolves every anchor against the Y.Doc into highlight decorations over `pmDoc`. The binding is
 * read from `state`; it is the same object in every state of the editor.
 */
const resolveHighlights = (
  state: EditorState,
  pmDoc: ProseMirrorNode,
  anchors: ReadonlyArray<AnchorRange>,
) => {
  const sync = ySyncPluginKey.getState(state)
  if (sync === undefined || anchors.length === 0) return DecorationSet.empty
  const { doc, type, mapping } = sync.binding
  const decorations: Decoration[] = []
  for (const anchor of anchors) {
    const from = relativePositionToAbsolutePosition(
      doc,
      type,
      Y.decodeRelativePosition(fromBase64(anchor.from)),
      mapping,
    )
    const to = relativePositionToAbsolutePosition(
      doc,
      type,
      Y.decodeRelativePosition(fromBase64(anchor.to)),
      mapping,
    )
    if (from === null || to === null || from >= to) continue
    decorations.push(
      Decoration.inline(
        from,
        to,
        {
          class: "bg-amber-200/60 dark:bg-amber-500/25 rounded-sm",
          "data-comment-id": anchor.id,
        },
        // Text typed at the start joins the range and text typed at the end does not, as for the
        // Yjs relative positions, which bind to the character before them.
        { inclusiveStart: true, inclusiveEnd: false },
      ),
    )
  }
  return DecorationSet.create(pmDoc, decorations)
}

/**
 * Highlights the text each open comment is anchored to. A local edit reaches the Y.Doc only after
 * the editor state is updated, so resolving anchors then would place them by the old text: local
 * edits map the highlights instead, and every other transaction (remote changes included, which
 * are already in the Y.Doc) resolves them afresh.
 */
export const CommentHighlight = Extension.create<{
  readonly getAnchors: () => ReadonlyArray<AnchorRange>
}>({
  name: "commentHighlight",

  addOptions() {
    return { getAnchors: () => [] }
  },

  addProseMirrorPlugins() {
    const { getAnchors } = this.options
    return [
      new Plugin<DecorationSet>({
        key: pluginKey,
        state: {
          init: () => DecorationSet.empty,
          apply: (tr, highlights, previous) => {
            const fromYjs = tr.getMeta(ySyncPluginKey)?.isChangeOrigin === true
            const local = tr.docChanged && !fromYjs
            return local
              ? highlights.map(tr.mapping, tr.doc)
              : resolveHighlights(previous, tr.doc, getAnchors())
          },
        },
        props: {
          decorations: (state) => pluginKey.getState(state),
        },
      }),
    ]
  },
})
