import { Extension, InputRule } from "@tiptap/core"
import type { Node as ProseMirrorNode } from "@tiptap/pm/model"

/** What the text typed after `[[` asks for. */
export type WikilinkQuery =
  /** `[[text`: docs (by title or alias), tasks, people, channels and events. */
  | { readonly kind: "search"; readonly text: string; readonly alias: string | null }
  /** `[[@text`: people. */
  | { readonly kind: "people"; readonly text: string; readonly alias: string | null }
  /** `[[~text`: channels. */
  | { readonly kind: "channel"; readonly text: string; readonly alias: string | null }
  /**
   * `[[Doc#text`: a heading of the doc titled `doc`; `[[Doc#^text`: one of its blocks. `doc` is
   * empty for `[[#text` and `[[#^text`, a heading or block of the current doc.
   */
  | {
      readonly kind: "anchor"
      readonly doc: string
      readonly block: boolean
      readonly text: string
      readonly alias: string | null
    }

/** Reads the text typed after `[[`; `|` starts the alias. */
export const parseWikilinkQuery = (query: string): WikilinkQuery => {
  const bar = query.indexOf("|")
  const target = bar === -1 ? query : query.slice(0, bar)
  const alias = bar === -1 ? null : query.slice(bar + 1).trim() || null
  if (target.startsWith("@")) return { kind: "people", text: target.slice(1).trim(), alias }
  if (target.startsWith("~")) return { kind: "channel", text: target.slice(1).trim(), alias }
  const hash = target.indexOf("#")
  if (hash === -1) return { kind: "search", text: target.trim(), alias }
  const doc = target.slice(0, hash).trim()
  const rest = target.slice(hash + 1)
  const block = rest.startsWith("^")
  return { kind: "anchor", doc, block, text: (block ? rest.slice(1) : rest).trim(), alias }
}

/** The id of the first heading in `doc` whose text is `text` (case-insensitive). */
const headingIdOf = (doc: ProseMirrorNode, text: string): string | null => {
  const wanted = text.toLowerCase()
  let found: string | null = null
  doc.descendants((node) => {
    if (found !== null) return false
    const id: unknown = node.attrs["id"]
    if (node.type.name === "heading" && typeof id === "string" && id !== "") {
      if (node.textContent.trim().toLowerCase() === wanted) found = id
      return false
    }
    return true
  })
  return found
}

/**
 * `[[Title]]`, `[[Title#Heading]]`, `[[Title#^id]]` and `[[Title|alias]]` typed in full (the
 * picker closes at `]]`) become an unresolved wikilink: dimmed, and creating the doc on click
 * resolves it. `[[#Heading]]` and `[[#^id]]` link a heading or block of the current doc (no
 * target id, no title); a heading is linked by its id when the doc has it.
 */
export const WikilinkInput = Extension.create({
  name: "wikilinkInput",
  addInputRules() {
    return [
      new InputRule({
        find: /\[\[([^[\]\n]+)\]\]$/,
        handler: ({ state, range, match }) => {
          const { wikilink } = state.schema.nodes
          const parsed = parseWikilinkQuery(match[1] ?? "")
          if (wikilink === undefined || parsed.kind === "people" || parsed.kind === "channel") {
            return null
          }
          const title = parsed.kind === "anchor" ? parsed.doc : parsed.text
          const sameDoc = parsed.kind === "anchor" && title === ""
          const anchor =
            parsed.kind !== "anchor" || parsed.text === ""
              ? null
              : parsed.block
                ? `^${parsed.text}`
                : ((sameDoc ? headingIdOf(state.doc, parsed.text) : null) ?? parsed.text)
          if (title === "" && anchor === null) return null
          state.tr.replaceWith(
            range.from,
            range.to,
            wikilink.create({
              targetType: "doc",
              targetId: null,
              title,
              anchor,
              alias: parsed.alias,
            }),
          )
        },
      }),
    ]
  },
})
