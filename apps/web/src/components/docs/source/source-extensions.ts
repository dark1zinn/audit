/**
 * CodeMirror extensions for source mode: the lossless id comments hidden and kept whole, block
 * ids dimmed, highlighting for the dialect's Obsidian syntax, and `[[` completion.
 */
import {
  autocompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete"
import { EditorState, RangeSetBuilder, type Extension } from "@codemirror/state"
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view"
import type { QueryClient } from "@tanstack/react-query"
import type { DocAnchor } from "@audit/domain/docs/schema"
import type { DocId } from "@audit/domain/ids"
import type { WikilinkTarget } from "@audit/editor/extensions"
import { extractAnchors } from "@audit/editor/links"
import { jsonToMarkdown } from "@audit/editor/markdown"
import { docSwitchQuery, quickFindQuery, searchResultsQuery } from "../../../lib/search.ts"
import { parseWikilinkQuery } from "../../mentions/wikilink-query.ts"
import { anchorsQuery } from "../queries.ts"
import type { JsonNode } from "@audit/editor/json"

/** `<!--audit:…-->` comments carrying ids, and the empty `<!---->` separator. */
const HIDDEN = /<!--audit:[^\n]*?-->|<!---->/g
/** A block id at the end of a line: ` ^a1b2c3`. */
const BLOCK_ID = / \^[A-Za-z0-9-]+$/
/** Obsidian syntax the Markdown grammar does not know. */
const OBSIDIAN = /!?\[\[[^\]\n]+\]\]|==[^=\n]+==|(?<![\w&])#[\p{L}\p{N}_/-]+|\$[^$\n]+\$/gu

const hidden = Decoration.replace({})
const blockId = Decoration.mark({ class: "cm-audit-block-id" })
const wikilink = Decoration.mark({ class: "cm-audit-wikilink" })
const highlight = Decoration.mark({ class: "cm-audit-highlight" })
const tag = Decoration.mark({ class: "cm-audit-tag" })
const math = Decoration.mark({ class: "cm-audit-math" })

const markFor = (text: string) =>
  text.startsWith("[[") || text.startsWith("![[")
    ? wikilink
    : text.startsWith("==")
      ? highlight
      : text.startsWith("#")
        ? tag
        : math

interface Decorations {
  readonly hidden: DecorationSet
  readonly marks: DecorationSet
}

const build = (view: EditorView): Decorations => {
  const hiddenRanges = new RangeSetBuilder<Decoration>()
  const marks: Array<{ from: number; to: number; mark: Decoration }> = []
  for (const { from, to } of view.visibleRanges) {
    let line = view.state.doc.lineAt(from)
    for (;;) {
      const text = line.text
      for (const match of text.matchAll(HIDDEN)) {
        const start = line.from + match.index
        hiddenRanges.add(start, start + match[0].length, hidden)
      }
      for (const match of text.matchAll(OBSIDIAN)) {
        const start = line.from + match.index
        marks.push({ from: start, to: start + match[0].length, mark: markFor(match[0]) })
      }
      const id = BLOCK_ID.exec(text)
      if (id !== null) marks.push({ from: line.from + id.index, to: line.to, mark: blockId })
      if (line.to >= to || line.number === view.state.doc.lines) break
      line = view.state.doc.line(line.number + 1)
    }
  }
  return {
    hidden: hiddenRanges.finish(),
    marks: Decoration.set(
      marks.map(({ from, to, mark }) => mark.range(from, to)),
      true,
    ),
  }
}

const decorations = ViewPlugin.fromClass(
  class {
    value: Decorations
    constructor(view: EditorView) {
      this.value = build(view)
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged) this.value = build(update.view)
    }
  },
  {
    provide: (plugin) => [
      EditorView.decorations.of((view) => view.plugin(plugin)?.value.hidden ?? Decoration.none),
      EditorView.decorations.of((view) => view.plugin(plugin)?.value.marks ?? Decoration.none),
      // The cursor steps over a hidden comment, and deleting next to one removes it whole.
      EditorView.atomicRanges.of((view) => view.plugin(plugin)?.value.hidden ?? Decoration.none),
    ],
  },
)

/**
 * Typing next to an id keeps the id attached to its block: text typed just before a hidden
 * comment goes after it (the comment belongs to the link before it), and text typed after a
 * line's ` ^id` goes before the id, unless it starts a new line.
 */
export const keepIdsAttached = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || !tr.isUserEvent("input")) return tr
  const changes: Array<{ from: number; to: number; insert: string }> = []
  tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    changes.push({ from: fromA, to: toA, insert: inserted.toString() })
  })
  const only = changes[0]
  if (changes.length !== 1 || only === undefined || only.from !== only.to) return tr
  const doc = tr.startState.doc
  const line = doc.lineAt(only.from)
  const after = line.text.slice(only.from - line.from)
  const comment = /^(?:<!--audit:[^\n]*?-->|<!---->)+/.exec(after)
  let at = only.from
  if (comment !== null && !only.insert.startsWith("\n")) at = only.from + comment[0].length
  else if (only.from === line.to && !only.insert.includes("\n")) {
    const id = BLOCK_ID.exec(line.text)
    if (id !== null) at = line.from + id.index
  }
  if (at === only.from) return tr
  return {
    changes: { from: at, insert: only.insert },
    selection: { anchor: at + only.insert.length },
    userEvent: "input.type",
  }
})

const theme = EditorView.theme({
  "&": { fontSize: "0.9375rem" },
  ".cm-content": { fontFamily: "var(--font-mono, ui-monospace, monospace)", padding: "0.5rem 0" },
  ".cm-audit-block-id": { opacity: "0.45", fontSize: "0.8em" },
  ".cm-audit-wikilink": { color: "var(--color-link, #2563eb)" },
  ".cm-audit-tag": { color: "var(--color-link, #2563eb)" },
  ".cm-audit-highlight": { backgroundColor: "color-mix(in srgb, yellow 35%, transparent)" },
  ".cm-audit-math": { fontStyle: "italic" },
  "&.cm-focused": { outline: "none" },
})

/** A link target as the `[[` completion offers it. */
export interface WikilinkSourceItem {
  readonly targetType: WikilinkTarget
  readonly targetId: string | null
  readonly anchor: string | null
  readonly alias: string | null
  readonly title: string
}

/**
 * The lossless Markdown of one wikilink, as source mode writes it (title, then its hidden ids). A
 * heading anchor shows `anchorText`, the heading's text, rather than its id.
 */
export const wikilinkSource = (item: WikilinkSourceItem, anchorText?: string): string => {
  const doc: JsonNode = {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "wikilink", attrs: { ...item } }] }],
  }
  return jsonToMarkdown(doc, {
    mode: "lossless",
    resolveAnchor: ({ anchor }) => (anchor === item.anchor ? anchorText : undefined),
  }).trim()
}

const LINKABLE: Record<string, true> = {
  doc: true,
  task: true,
  user: true,
  channel: true,
  event: true,
}
const isLinkable = (type: string): type is Exclude<WikilinkTarget, "file"> =>
  LINKABLE[type] === true

export interface WikilinkCompletionOptions {
  readonly queryClient: QueryClient
  readonly docId: DocId
  readonly docTitle: () => string
  /** The doc as it is now, for links to its own headings and blocks. */
  readonly currentDoc: () => JsonNode
}

/**
 * `[[` completion with the picker's reads (permission-filtered search, people search and a doc's
 * stored anchors). Picking a row writes the link with its ids, which the editor then hides.
 */
export const wikilinkCompletion =
  ({ queryClient, docId, docTitle, currentDoc }: WikilinkCompletionOptions) =>
  async (context: CompletionContext): Promise<CompletionResult | null> => {
    const typed = context.matchBefore(/!?\[\[[^\]\n]*/)
    if (typed === null) return null
    const open = typed.text.indexOf("[[") + 2
    const parsed = parseWikilinkQuery(typed.text.slice(open))
    const closing = context.state.sliceDoc(context.pos, context.pos + 2) === "]]" ? 2 : 0
    const option = (
      label: string,
      type: string,
      item: WikilinkSourceItem,
      anchorText?: string,
    ): Completion => ({
      label,
      type,
      apply: (view, _completion, _from, to) => {
        const link = wikilinkSource(item, anchorText)
        const insert = typed.text.startsWith("!") ? `!${link}` : link
        view.dispatch({
          changes: { from: typed.from, to: to + closing, insert },
          selection: { anchor: typed.from + insert.length },
          userEvent: "input.complete",
        })
      },
    })
    if (parsed.kind !== "anchor") {
      // `[[@` and `[[~` search one type, as the picker does: people or channels.
      const hits =
        parsed.kind === "search"
          ? await queryClient.fetchQuery(quickFindQuery(parsed.text))
          : (
              await queryClient.fetchQuery(
                searchResultsQuery({
                  q: parsed.text,
                  types: parsed.kind === "channel" ? "channel" : "user",
                  limit: 10,
                }),
              )
            ).hits
      // Docs known by another name: linked by their title, showing the alias typed.
      const aliased =
        parsed.kind === "search" && parsed.text !== ""
          ? (await queryClient.fetchQuery(docSwitchQuery(parsed.text))).filter(
              (hit, at, all) =>
                hit.match === "alias" &&
                !hits.some((listed) => listed.entityId === hit.docId) &&
                all.findIndex((other) => other.match === "alias" && other.docId === hit.docId) ===
                  at,
            )
          : []
      return {
        from: typed.from + open,
        filter: false,
        options: [
          ...hits.flatMap((hit) =>
            isLinkable(hit.type)
              ? [
                  option(hit.title, hit.type, {
                    targetType: hit.type,
                    targetId: hit.entityId,
                    anchor: null,
                    alias: parsed.alias,
                    title: hit.title,
                  }),
                ]
              : [],
          ),
          ...aliased.map((hit) =>
            option(`${hit.text} (${hit.title})`, "doc", {
              targetType: "doc",
              targetId: hit.docId,
              anchor: null,
              alias: parsed.alias ?? hit.text,
              title: hit.title,
            }),
          ),
        ],
      }
    }
    // `[[#` and `[[#^` (no doc), or the doc's own title: its headings and blocks as the text has
    // them now, unsaved ones included.
    const inCurrent = parsed.doc === "" || parsed.doc.toLowerCase() === docTitle().toLowerCase()
    let found: { readonly id: string; readonly title: string }
    let anchors: ReadonlyArray<DocAnchor>
    if (inCurrent) {
      found = { id: docId, title: docTitle() }
      anchors = extractAnchors(currentDoc())
    } else {
      const docs = await queryClient.fetchQuery(
        searchResultsQuery({ q: parsed.doc, types: "doc", limit: 10 }),
      )
      const hit =
        docs.hits.find((candidate) => candidate.title.toLowerCase() === parsed.doc.toLowerCase()) ??
        docs.hits[0]
      if (hit === undefined) return null
      found = { id: hit.entityId, title: hit.title }
      anchors = await queryClient.fetchQuery(anchorsQuery(hit.entityId as DocId))
    }
    const kind = parsed.block ? "block" : "heading"
    const needle = parsed.text.toLowerCase()
    return {
      from: typed.from + open,
      filter: false,
      options: anchors
        .filter((anchor) => anchor.kind === kind && anchor.text.toLowerCase().includes(needle))
        .slice(0, 20)
        .map((anchor) =>
          option(
            anchor.text === "" ? `^${anchor.anchorId}` : anchor.text,
            kind,
            {
              targetType: "doc",
              targetId: found.id,
              anchor: parsed.block ? `^${anchor.anchorId}` : anchor.anchorId,
              alias: parsed.alias,
              title: found.title,
            },
            parsed.block || anchor.text === "" ? undefined : anchor.text,
          ),
        ),
    }
  }

/** Everything source mode adds on top of the Markdown language. */
export const sourceExtensions = (options: WikilinkCompletionOptions): Extension => [
  decorations,
  keepIdsAttached,
  theme,
  EditorView.lineWrapping,
  autocompletion({ override: [wikilinkCompletion(options)], activateOnTyping: true }),
]
