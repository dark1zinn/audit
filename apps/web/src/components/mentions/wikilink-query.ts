import { Extension, InputRule } from "@tiptap/core"

/** What the text typed after `[[` asks for. */
export type WikilinkQuery =
  /** `[[text`: docs (by title), tasks, people, channels and events. */
  | { readonly kind: "search"; readonly text: string; readonly alias: string | null }
  /** `[[@text`: people. */
  | { readonly kind: "people"; readonly text: string; readonly alias: string | null }
  /**
   * `[[Doc#text`: a heading of the doc titled `doc`; `[[Doc#^text`: one of its blocks. `doc` is
   * empty for `[[#^text`, a block of the current doc.
   */
  | {
      readonly kind: "anchor"
      readonly doc: string
      readonly block: boolean
      readonly text: string
      readonly alias: string | null
    }
  /** `[[#text` (a channel, or a heading of the current doc): not offered yet. */
  | { readonly kind: "none" }

/** Reads the text typed after `[[`; `|` starts the alias. */
export const parseWikilinkQuery = (query: string): WikilinkQuery => {
  const bar = query.indexOf("|")
  const target = bar === -1 ? query : query.slice(0, bar)
  const alias = bar === -1 ? null : query.slice(bar + 1).trim() || null
  if (target.startsWith("@")) return { kind: "people", text: target.slice(1).trim(), alias }
  const hash = target.indexOf("#")
  if (hash === -1) return { kind: "search", text: target.trim(), alias }
  const doc = target.slice(0, hash).trim()
  const rest = target.slice(hash + 1)
  const block = rest.startsWith("^")
  if (doc === "" && !block) return { kind: "none" }
  return { kind: "anchor", doc, block, text: (block ? rest.slice(1) : rest).trim(), alias }
}

/**
 * `[[Title]]`, `[[Title#Heading]]`, `[[Title#^id]]` and `[[Title|alias]]` typed in full (the
 * picker closes at `]]`) become an unresolved wikilink: dimmed, and creating the doc on click
 * resolves it. `[[#^id]]` links a block of the current doc.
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
          if (wikilink === undefined || parsed.kind === "none" || parsed.kind === "people") {
            return null
          }
          const title = parsed.kind === "anchor" ? parsed.doc : parsed.text
          const anchor =
            parsed.kind === "anchor" && parsed.text !== ""
              ? `${parsed.block ? "^" : ""}${parsed.text}`
              : null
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
