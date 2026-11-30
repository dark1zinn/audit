import { Extension, InputRule } from "@tiptap/core"
import { isTagPath } from "@audit/editor/sanitize"

/**
 * `#area/sub` typed after a space or at the start of a line, then ended by a space or punctuation.
 * Groups: what precedes the `#`, the path, the ending character.
 */
export const TAG_INPUT = /(^|\s)#([\p{L}\p{N}_/-]+)([\s.,;:!?)])$/u

/**
 * Turns a typed `#area/sub` into a tag (lowercased) once a space or punctuation follows it, in the
 * editors whose tags count: doc bodies and task descriptions (not comments, events or chat). Paths
 * that are no valid tag (`#1`, `#a/`) stay text.
 */
export const TagInput = Extension.create({
  name: "tagInput",

  addInputRules() {
    const editor = this.editor
    return [
      new InputRule({
        find: TAG_INPUT,
        handler: ({ state, range, match }) => {
          const [, before = "", raw = "", end = " "] = match
          const path = raw.toLowerCase()
          const type = editor.schema.nodes.tag
          if (type === undefined || !isTagPath(path)) return null
          const from = range.from + before.length
          state.tr.replaceWith(from, range.to, type.create({ path })).insertText(end, from + 1)
        },
      }),
    ]
  },
})
