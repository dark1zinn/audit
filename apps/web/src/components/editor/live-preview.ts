import { Extension } from "@tiptap/core"
import { t } from "@lingui/core/macro"
import type { Attrs, Mark, Node as PmNode } from "@tiptap/pm/model"
import { lift } from "@tiptap/pm/commands"
import {
  Plugin,
  PluginKey,
  Selection,
  TextSelection,
  type EditorState,
  type Transaction,
} from "@tiptap/pm/state"
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view"
import { escapeRaw, parseTarget } from "@audit/editor/markdown-inline"
import { extractAnchors } from "@audit/editor/links"
import { isSafeHref } from "@audit/editor/sanitize"
import type { DocAnchor } from "@audit/domain/docs/schema"

/** The Markdown written around each mark (the `link` closing also carries its destination). */
const MARK_SYNTAX: Readonly<Record<string, readonly [string, string]>> = {
  bold: ["**", "**"],
  italic: ["*", "*"],
  strike: ["~~", "~~"],
  highlight: ["==", "=="],
  underline: ["<u>", "</u>"],
  code: ["`", "`"],
  link: ["[", "]"],
}

/** An inline source field open on a link's destination or on a wikilink. */
type Editing =
  | {
      readonly kind: "link"
      readonly id: number
      readonly from: number
      readonly to: number
      readonly caret: "start" | "end"
    }
  | {
      readonly kind: "wikilink"
      readonly id: number
      readonly pos: number
      readonly caret: "start" | "end"
    }

interface RevealState {
  /** The editor (or a source field inside it) has focus. */
  readonly focused: boolean
  readonly editing: Editing | null
  /** The doc being edited, whose own headings are read from the editor. */
  readonly docId: string | null
  /** Other docs' headings, id → text, by doc id, as loaded so far. */
  readonly anchors: ReadonlyMap<string, ReadonlyMap<string, string>>
  /** Link targets' current titles as loaded so far; `null` when the viewer may not see one. */
  readonly titles: ReadonlyMap<string, string | null>
}

type Meta = {
  readonly focused?: boolean
  readonly editing?: Editing | null
  readonly anchors?: readonly [string, ReadonlyMap<string, string>]
  readonly titles?: readonly [string, string | null]
}

export const livePreviewKey = new PluginKey<RevealState>("livePreview")

/** A run of text carrying one syntax mark. */
interface MarkRange {
  readonly mark: Mark
  readonly from: number
  readonly to: number
}

/**
 * One piece of revealed syntax at `pos`. `open`/`close` belong to a mark range (crossing one with
 * the arrow keys moves the caret in or out of the mark); `atomOpen`/`atomClose` wrap an inline atom
 * (wikilink, formula); `prefix` is a block's `> ` and `#`s.
 */
interface Marker {
  readonly pos: number
  readonly kind: "prefix" | "atomClose" | "close" | "open" | "atomOpen"
  readonly text: string
  readonly range?: MarkRange
  /** The atom an `atom*` marker wraps, at `atomPos`. */
  readonly atom?: PmNode
  readonly atomPos?: number
  /** The `atomOpen` of a wikilink drawn as its whole source: its chip is hidden meanwhile. */
  readonly source?: boolean
}

const KIND_ORDER: Readonly<Record<Marker["kind"], number>> = {
  prefix: 0,
  atomClose: 1,
  close: 2,
  open: 3,
  atomOpen: 4,
}

/** A mark's place in the schema, the order ProseMirror keeps mark sets in. */
const rankOf = (mark: Mark) => Object.keys(mark.type.schema.marks).indexOf(mark.type.name)

/** Visual order of markers at one position: inner closings before outer ones, then openings. */
const compareMarkers = (a: Marker, b: Marker): number => {
  const kind = KIND_ORDER[a.kind] - KIND_ORDER[b.kind]
  if (kind !== 0 || a.range === undefined || b.range === undefined) return kind
  if (a.kind === "close") {
    return b.range.from - a.range.from || rankOf(b.range.mark) - rankOf(a.range.mark)
  }
  return b.range.to - a.range.to || rankOf(a.range.mark) - rankOf(b.range.mark)
}

/** Runs of each syntax mark in the textblock whose content starts at `start`. */
const markRanges = (block: PmNode, start: number): MarkRange[] => {
  const ranges: MarkRange[] = []
  let open: Array<{ mark: Mark; from: number }> = []
  let pos = start
  const closeMissing = (marks: readonly Mark[]) => {
    open = open.filter((entry) => {
      if (entry.mark.isInSet(marks)) return true
      ranges.push({ mark: entry.mark, from: entry.from, to: pos })
      return false
    })
  }
  block.forEach((child) => {
    closeMissing(child.marks)
    for (const mark of child.marks) {
      if (MARK_SYNTAX[mark.type.name] === undefined) continue
      if (!open.some((entry) => entry.mark.eq(mark))) open.push({ mark, from: pos })
    }
    pos += child.nodeSize
  })
  closeMissing([])
  return ranges
}

/** Heading id → text of the doc a wikilink points at; `null` while unknown (or not a doc). */
const headingTexts = (state: EditorState, attrs: Attrs): ReadonlyMap<string, string> | null => {
  if (attrs.targetType !== "doc") return null
  const plugin = livePreviewKey.getState(state)
  const targetId = typeof attrs.targetId === "string" ? attrs.targetId : null
  const sameDoc = targetId === null ? attrs.title === "" : targetId === plugin?.docId
  if (!sameDoc) return targetId === null ? null : (plugin?.anchors.get(targetId) ?? null)
  return new Map(
    extractAnchors(state.doc.toJSON())
      .filter((anchor) => anchor.kind === "heading")
      .map((anchor) => [anchor.anchorId, anchor.text]),
  )
}

/** A wikilink's anchor as written: a heading by its current text, a block as `^id`. */
const shownAnchor = (state: EditorState, attrs: Attrs): string | null => {
  const anchor = typeof attrs.anchor === "string" ? attrs.anchor : null
  if (anchor === null || anchor.startsWith("^")) return anchor
  return headingTexts(state, attrs)?.get(anchor) ?? anchor
}

/**
 * The title a wikilink's source names: the target's current title (as portable export writes it),
 * the stored title of an unresolved link, `""` for a same-note link. `undefined` while it loads or
 * when the viewer may not see the target: the chip's text is all that may be shown then.
 */
const sourceTitle = (state: EditorState, attrs: Attrs): string | undefined => {
  const stored = typeof attrs.title === "string" ? attrs.title : ""
  if (typeof attrs.targetId !== "string") return stored
  return livePreviewKey.getState(state)?.titles.get(attrs.targetId) ?? undefined
}

/** The text inside `[[…]]` naming a wikilink's target (no alias). */
const targetSource = (attrs: Attrs, title: string, anchor: string | null): string => {
  if (attrs.targetType === "user") return `@${escapeRaw(title)}`
  if (attrs.targetType === "channel") return `~${escapeRaw(title)}`
  const shown = anchor === null ? "" : `#${escapeRaw(anchor)}`
  return `${/^[@~]/.test(title) ? "\\" : ""}${escapeRaw(title)}${shown}`
}

const aliasOf = (attrs: Attrs): string | null =>
  typeof attrs.alias === "string" && attrs.alias.length > 0 ? attrs.alias : null

/** The whole text inside `[[…]]`, as revealed and as the source field edits it. */
const wikilinkSource = (attrs: Attrs, title: string, anchor: string | null): string => {
  const alias = aliasOf(attrs)
  return `${targetSource(attrs, title, anchor)}${alias === null ? "" : `|${escapeRaw(alias)}`}`
}

/** `> ` per enclosing quote and `#`s for a heading, before the textblock at `$start`. */
const prefixOf = (state: EditorState, start: number): string => {
  const $start = state.doc.resolve(start)
  let quotes = 0
  for (let depth = $start.depth - 1; depth > 0; depth--) {
    if ($start.node(depth).type.name === "blockquote") quotes += 1
  }
  const block = $start.parent
  const level = block.type.name === "heading" ? Number(block.attrs.level ?? 1) : 0
  return `${"> ".repeat(quotes)}${level > 0 ? `${"#".repeat(level)} ` : ""}`
}

/** Every piece of syntax of the textblock whose content starts at `start`. */
const markersOf = (state: EditorState, start: number): Marker[] => {
  const block = state.doc.resolve(start).parent
  const markers: Marker[] = []
  const prefix = prefixOf(state, start)
  if (prefix !== "") markers.push({ pos: start, kind: "prefix", text: prefix })
  for (const range of markRanges(block, start)) {
    const [open, close] = MARK_SYNTAX[range.mark.type.name] ?? ["", ""]
    markers.push({ pos: range.from, kind: "open", text: open, range })
    markers.push({ pos: range.to, kind: "close", text: close, range })
  }
  block.forEach((child, offset) => {
    const pos = start + offset
    let around: readonly [string, string] | null = null
    if (child.type.name === "wikilink") {
      const title = sourceTitle(state, child.attrs)
      // Known: the source replaces the chip. Otherwise only the brackets go around the chip.
      if (title !== undefined) {
        const text = `[[${wikilinkSource(child.attrs, title, shownAnchor(state, child.attrs))}`
        markers.push({ pos, kind: "atomOpen", text, atom: child, atomPos: pos, source: true })
        markers.push({
          pos: pos + 1,
          kind: "atomClose",
          text: "]]",
          atom: child,
          atomPos: pos,
          source: true,
        })
        return
      }
      around = ["[[", "]]"]
    } else if (child.type.name === "mathInline") around = ["$", "$"]
    if (around === null) return
    markers.push({ pos, kind: "atomOpen", text: around[0], atom: child, atomPos: pos })
    markers.push({ pos: pos + 1, kind: "atomClose", text: around[1], atom: child, atomPos: pos })
  })
  return markers
}

/** The marks text typed at `pos` would get: the caret's side of a mark boundary. */
const activeMarks = (state: EditorState, pos: number): readonly Mark[] => {
  const { selection } = state
  if (selection.empty && selection.head === pos && state.storedMarks !== null) {
    return state.storedMarks
  }
  return state.doc.resolve(pos).marks()
}

/** Whether `marker` is drawn before a caret at its position. */
const leftOfCaret = (marker: Marker, active: readonly Mark[]): boolean => {
  switch (marker.kind) {
    case "prefix":
    case "atomClose":
      return true
    case "atomOpen":
      return false
    case "open":
      return marker.range?.mark.isInSet(active) === true
    case "close":
      return marker.range?.mark.isInSet(active) !== true
  }
}

interface Placed {
  readonly marker: Marker
  /** Widget side: negative before the caret, positive after it, ordered. */
  readonly side: number
}

/** The markers at one position in drawing order, each with its widget side. */
const place = (state: EditorState, markers: readonly Marker[]): Placed[] => {
  if (markers.length === 0) return []
  const active = activeMarks(state, markers[0]?.pos ?? 0)
  const sorted = markers.toSorted(compareMarkers)
  const left = sorted.filter((marker) => leftOfCaret(marker, active))
  const right = sorted.filter((marker) => !leftOfCaret(marker, active))
  return [
    ...left.map((marker, index) => ({ marker, side: index - left.length })),
    ...right.map((marker, index) => ({ marker, side: index + 1 })),
  ]
}

/** Textblocks holding the selection's ends (and the open source field), by content start. */
const revealedBlocks = (state: EditorState, editing: Editing | null): number[] => {
  const starts = new Set<number>()
  const add = (pos: number) => {
    const $pos = state.doc.resolve(pos)
    if ($pos.parent.isTextblock) starts.add($pos.start())
  }
  add(state.selection.head)
  add(state.selection.anchor)
  if (editing !== null) add(editing.kind === "link" ? editing.from : editing.pos)
  return [...starts]
}

/** Markers of the revealed blocks grouped by position, in drawing order. */
const placedMarkers = (state: EditorState, editing: Editing | null): Placed[] => {
  const byPos = new Map<number, Marker[]>()
  for (const start of revealedBlocks(state, editing)) {
    for (const marker of markersOf(state, start)) {
      byPos.set(marker.pos, [...(byPos.get(marker.pos) ?? []), marker])
    }
  }
  return [...byPos.values()].flatMap((markers) => place(state, markers))
}

/** The placed markers at the caret, when the selection is a caret in a revealed block. */
const markersAtCaret = (state: EditorState): Placed[] => {
  const { selection } = state
  if (!selection.empty) return []
  return placedMarkers(state, null).filter((placed) => placed.marker.pos === selection.head)
}

const isRevealing = (state: EditorState) => {
  const plugin = livePreviewKey.getState(state)
  return plugin !== undefined && (plugin.focused || plugin.editing !== null)
}

let nextEditing = 0

/** Opens the source field of a link's destination or a wikilink. */
const openEditing = (
  view: EditorView,
  target: { kind: "link"; from: number; to: number } | { kind: "wikilink"; pos: number },
  caret: "start" | "end",
) => {
  nextEditing += 1
  const editing: Editing = { ...target, id: nextEditing, caret }
  view.dispatch(view.state.tr.setMeta(livePreviewKey, { editing } satisfies Meta))
}

const syntaxSpan = (text: string) => {
  const span = document.createElement("span")
  span.className = "live-syntax"
  span.textContent = text
  return span
}

/**
 * Wires a source field: Enter or an arrow key past either end commits it and puts the caret on
 * that side, Escape cancels, leaving the field commits. `commit` gets `null` to cancel and returns
 * a transaction, or `null` when the value is refused (the field stays open).
 */
const wireField = (
  view: EditorView,
  input: HTMLInputElement,
  caret: "start" | "end",
  commit: (value: string | null, exit: "before" | "after" | "keep") => Transaction | null,
) => {
  let done = false
  const finish = (value: string | null, exit: "before" | "after" | "keep", focused: boolean) => {
    if (done) return true
    const tr = commit(value, exit)
    if (tr === null) {
      input.setAttribute("aria-invalid", "true")
      return false
    }
    done = true
    view.dispatch(tr.setMeta(livePreviewKey, { editing: null, focused } satisfies Meta))
    if (focused) view.focus()
    return true
  }
  input.addEventListener("keydown", (event) => {
    if (event.isComposing) return
    const atStart = input.selectionStart === 0 && input.selectionEnd === 0
    const atEnd =
      input.selectionStart === input.value.length && input.selectionEnd === input.value.length
    if (event.key === "Enter") {
      event.preventDefault()
      finish(input.value, "after", true)
    } else if (event.key === "Escape") {
      event.preventDefault()
      finish(null, caret === "start" ? "before" : "after", true)
    } else if (event.key === "ArrowLeft" && atStart && !event.shiftKey) {
      if (finish(input.value, "before", true)) event.preventDefault()
    } else if (event.key === "ArrowRight" && atEnd && !event.shiftKey) {
      if (finish(input.value, "after", true)) event.preventDefault()
    }
  })
  input.addEventListener("input", () => input.removeAttribute("aria-invalid"))
  input.addEventListener("blur", (event) => {
    const inside = event.relatedTarget instanceof Node && view.dom.contains(event.relatedTarget)
    // A refused value is dropped rather than kept open once focus has gone.
    if (!finish(input.value, "keep", inside)) finish(null, "keep", inside)
  })
  queueMicrotask(() => {
    if (!input.isConnected || done) return
    input.focus()
    const at = caret === "start" ? 0 : input.value.length
    input.setSelectionRange(at, at)
  })
}

const sourceInput = (value: string, label: string) => {
  const input = document.createElement("input")
  input.className = "live-source-input"
  input.value = value
  input.spellcheck = false
  input.size = Math.max(value.length, 4)
  input.setAttribute("aria-label", label)
  input.addEventListener("input", () => {
    input.size = Math.max(input.value.length, 4)
  })
  return input
}

/** The link mark covering `from`, if any. */
const linkAt = (doc: PmNode, from: number): Mark | null =>
  doc.nodeAt(from)?.marks.find((mark) => mark.type.name === "link") ?? null

/** Saves a link destination; an empty one removes the link, an unsafe one is refused. */
const commitLink = (
  state: EditorState,
  editing: Extract<Editing, { kind: "link" }>,
  value: string | null,
  exit: "before" | "after" | "keep",
): Transaction | null => {
  const { tr } = state
  const mark = linkAt(state.doc, editing.from)
  const href = value?.trim() ?? null
  if (mark !== null && href !== null && href !== mark.attrs.href) {
    if (href === "") tr.removeMark(editing.from, editing.to, mark.type)
    else if (!isSafeHref(href)) return null
    else {
      tr.removeMark(editing.from, editing.to, mark.type)
      tr.addMark(editing.from, editing.to, mark.type.create({ ...mark.attrs, href }))
    }
  }
  if (exit !== "keep") {
    tr.setSelection(TextSelection.create(tr.doc, editing.to))
    // Before the `](…)`: still inside the link text; after it: outside.
    const link = linkAt(tr.doc, editing.from)
    const marks = tr.doc.resolve(editing.to).marks()
    if (link !== null) {
      tr.setStoredMarks(exit === "before" ? link.addToSet(marks) : link.removeFromSet(marks))
    }
  }
  return tr
}

/** People and channels are named apart from docs, tasks and files (`@`, `~`). */
const targetKind = (type: unknown) => (type === "user" || type === "channel" ? type : "other")

/**
 * Saves a wikilink's source. The same target text keeps the resolved target (only the alias or
 * anchor changes); another target becomes an unresolved link to that title. Empty removes it.
 */
const commitWikilink = (
  state: EditorState,
  editing: Extract<Editing, { kind: "wikilink" }>,
  value: string | null,
  exit: "before" | "after" | "keep",
): Transaction | null => {
  const { tr } = state
  const node = state.doc.nodeAt(editing.pos)
  if (node === null || node.type.name !== "wikilink") return tr
  const title = sourceTitle(state, node.attrs)
  let after = editing.pos + node.nodeSize
  const texts = headingTexts(state, node.attrs)
  const before =
    title === undefined ? null : wikilinkSource(node.attrs, title, shownAnchor(state, node.attrs))
  if (value !== null && before !== null && value !== before) {
    const parsed = value.trim() === "" ? null : parseTarget(value.trim(), null)
    if (parsed === null) {
      tr.delete(editing.pos, after)
      after = editing.pos
    } else {
      const sameTarget =
        parsed.title === title &&
        targetKind(parsed.targetType) === targetKind(node.attrs.targetType)
      // A heading named by its text is stored by its id (an id or unknown text stays as typed).
      const named = parsed.anchor
      const headingId =
        sameTarget &&
        named !== null &&
        !named.startsWith("^") &&
        texts !== null &&
        !texts.has(named)
          ? (
              [...texts].find(([, text]) => text === named) ??
              [...texts].find(([, text]) => text.toLowerCase() === named.toLowerCase())
            )?.[0]
          : undefined
      const anchor = headingId ?? named
      const attrs = sameTarget
        ? { ...node.attrs, anchor, alias: parsed.alias }
        : { ...parsed, targetId: null }
      tr.setNodeMarkup(editing.pos, undefined, attrs)
    }
  }
  if (exit !== "keep") {
    tr.setSelection(TextSelection.create(tr.doc, exit === "before" ? editing.pos : after))
  }
  return tr
}

/** The widget drawing one marker (with a source field when its link or wikilink is being edited). */
const markerWidget = (placed: Placed, editing: Editing | null): Decoration => {
  const { marker, side } = placed
  const range = marker.range
  const isLink = range?.mark.type.name === "link" && marker.kind === "close"
  const href = isLink ? String(range?.mark.attrs.href ?? "") : ""
  const editingLink =
    isLink && editing?.kind === "link" && editing.from === range?.from && editing.to === range.to
      ? editing
      : null
  const key = editingLink
    ? `live:edit:${editingLink.id}`
    : // A wikilink's `]]` becomes clickable once its source is known: drawn anew then.
      `live:${marker.kind}:${side}:${marker.text}${isLink ? `(${href})` : ""}${marker.source === true ? ":source" : ""}`
  return Decoration.widget(
    marker.pos,
    (view, getPos) => {
      const root = syntaxSpan(marker.text)
      root.contentEditable = "false"
      root.dataset["liveSyntax"] = marker.kind
      if (marker.atom?.type.name === "wikilink" && marker.source === true) {
        root.classList.add("live-syntax-action")
        root.title = t`Edit the link source`
        root.addEventListener("mousedown", (event) => event.preventDefault())
        root.addEventListener("click", () => {
          const pos = getPos()
          if (pos === undefined) return
          openEditing(
            view,
            { kind: "wikilink", pos: marker.kind === "atomOpen" ? pos : pos - 1 },
            "end",
          )
        })
      }
      if (!isLink || range === undefined) return root
      // `](destination)`: the destination opens as a source field.
      root.append("(")
      if (editingLink === null) {
        const url = document.createElement("span")
        url.className = "live-syntax-action"
        url.textContent = href
        url.title = t`Edit the link address`
        url.addEventListener("mousedown", (event) => event.preventDefault())
        url.addEventListener("click", () => {
          const pos = getPos()
          if (pos === undefined) return
          // The link as it is now: its text may have changed since this widget was drawn.
          const $pos = view.state.doc.resolve(pos)
          const current = markRanges($pos.parent, $pos.start()).find(
            (candidate) => candidate.to === pos && candidate.mark.type.name === "link",
          )
          if (current === undefined) return
          openEditing(view, { kind: "link", from: current.from, to: current.to }, "end")
        })
        root.append(url)
      } else {
        const input = sourceInput(href, t`Link address`)
        wireField(view, input, editingLink.caret, (value, exit) => {
          const current = livePreviewKey.getState(view.state)?.editing
          return current?.kind === "link"
            ? commitLink(view.state, current, value, exit)
            : view.state.tr
        })
        root.append(input)
      }
      root.append(")")
      return root
    },
    { side, key, marks: [], ignoreSelection: true, stopEvent: () => true },
  )
}

/** A wikilink's source field, drawn in place of its chip. */
const wikilinkField = (editing: Extract<Editing, { kind: "wikilink" }>, node: PmNode) =>
  Decoration.widget(
    editing.pos,
    (view) => {
      const root = syntaxSpan("[[")
      root.contentEditable = "false"
      root.dataset["liveSyntax"] = "source"
      const title = sourceTitle(view.state, node.attrs) ?? ""
      const source = wikilinkSource(node.attrs, title, shownAnchor(view.state, node.attrs))
      const input = sourceInput(source, t`Link source`)
      wireField(view, input, editing.caret, (value, exit) => {
        const current = livePreviewKey.getState(view.state)?.editing
        return current?.kind === "wikilink"
          ? commitWikilink(view.state, current, value, exit)
          : view.state.tr
      })
      root.append(input, "]]")
      return root
    },
    {
      side: 1,
      key: `live:edit:${editing.id}`,
      marks: [],
      ignoreSelection: true,
      stopEvent: () => true,
    },
  )

const decorate = (state: EditorState): DecorationSet => {
  const plugin = livePreviewKey.getState(state)
  if (plugin === undefined || !isRevealing(state)) return DecorationSet.empty
  const { editing } = plugin
  const decorations: Decoration[] = []
  const edited = editing?.kind === "wikilink" ? editing : null
  const editedNode = edited === null ? null : state.doc.nodeAt(edited.pos)
  for (const placed of placedMarkers(state, editing)) {
    if (edited !== null && placed.marker.atomPos === edited.pos) continue
    decorations.push(markerWidget(placed, editing))
    // A wikilink drawn as its source: the chip would repeat its title.
    if (placed.marker.kind === "atomOpen" && placed.marker.source === true) {
      const at = placed.marker.pos
      decorations.push(Decoration.node(at, at + 1, { class: "live-source-hidden" }))
    }
  }
  if (edited !== null && editedNode !== null) {
    decorations.push(
      Decoration.node(edited.pos, edited.pos + editedNode.nodeSize, {
        class: "live-source-hidden",
      }),
      wikilinkField(edited, editedNode),
    )
  }
  return DecorationSet.create(state.doc, decorations)
}

/** Keeps an open source field on its link or wikilink while the document changes. */
const mapEditing = (editing: Editing | null, tr: Transaction): Editing | null => {
  if (editing === null || !tr.docChanged) return editing
  if (editing.kind === "wikilink") {
    const mapped = tr.mapping.mapResult(editing.pos, 1)
    if (mapped.deleted) return null
    return tr.doc.nodeAt(mapped.pos)?.type.name === "wikilink"
      ? { ...editing, pos: mapped.pos }
      : null
  }
  const from = tr.mapping.map(editing.from, 1)
  const to = tr.mapping.map(editing.to, -1)
  return from < to ? { ...editing, from, to } : null
}

/** Flips whether text typed at the caret gets `mark`: the caret crosses its syntax. */
const toggleStored = (state: EditorState, mark: Mark): Transaction => {
  const active = activeMarks(state, state.selection.head)
  return state.tr.setStoredMarks(
    mark.isInSet(active) ? mark.removeFromSet(active) : mark.addToSet(active),
  )
}

/** Backspace just after a block's `#`s or `> `: one `#` (or the quote) goes. */
const deletePrefix = (view: EditorView): boolean => {
  const { state } = view
  const $head = state.selection.$head
  const block = $head.parent
  if (block.type.name === "heading") {
    const level = Number(block.attrs.level ?? 1)
    const pos = $head.before()
    const paragraph = state.schema.nodes.paragraph
    if (level > 1) {
      view.dispatch(state.tr.setNodeMarkup(pos, undefined, { ...block.attrs, level: level - 1 }))
    } else if (paragraph !== undefined) {
      // Block ids and the like survive the change of type.
      const keys = Object.keys(paragraph.spec.attrs ?? {}).filter((key) => key in block.attrs)
      const attrs = Object.fromEntries(keys.map((key) => [key, block.attrs[key]]))
      view.dispatch(state.tr.setNodeMarkup(pos, paragraph, attrs))
    }
    return true
  }
  if ($head.depth > 1 && $head.node($head.depth - 1).type.name === "blockquote") {
    return lift(state, view.dispatch)
  }
  return false
}

type Key = "ArrowLeft" | "ArrowRight" | "Backspace" | "Delete"

/** Moves past the end of a block when the caret already left every mark there. */
const leaveBlockEnd = (view: EditorView): boolean => {
  const { state } = view
  const $head = state.selection.$head
  if (state.storedMarks === null || $head.pos !== $head.end()) return false
  const next = Selection.findFrom(state.doc.resolve($head.after()), 1, true)
  if (next === null) return true
  view.dispatch(state.tr.setSelection(next).scrollIntoView())
  return true
}

/**
 * The keys that edit revealed syntax as text, with the caret on a marker:
 * arrows cross it (in or out of a mark, into a link's destination or a wikilink's source),
 * Backspace/Delete remove the syntax next to the caret, and the formatting with it.
 */
const handleKey = (view: EditorView, key: Key): boolean => {
  const { state } = view
  if (view.composing || !view.editable || !isRevealing(state)) return false
  const placed = markersAtCaret(state)
  const before = placed.filter((entry) => entry.side < 0).at(-1)?.marker
  const after = placed.find((entry) => entry.side > 0)?.marker
  const marker = key === "ArrowLeft" || key === "Backspace" ? before : after
  if (marker === undefined) return key === "ArrowRight" ? leaveBlockEnd(view) : false
  const range = marker.range
  switch (key) {
    case "ArrowLeft":
    case "ArrowRight": {
      // A link whose target the viewer may not see (or still loads) is stepped over whole.
      if (marker.atom?.type.name === "wikilink" && marker.source !== true) return false
      if (marker.atom?.type.name === "wikilink" && marker.atomPos !== undefined) {
        openEditing(
          view,
          { kind: "wikilink", pos: marker.atomPos },
          key === "ArrowRight" ? "start" : "end",
        )
        return true
      }
      if (range === undefined) return false
      if (range.mark.type.name === "link" && marker.kind === "close") {
        openEditing(
          view,
          { kind: "link", from: range.from, to: range.to },
          key === "ArrowRight" ? "start" : "end",
        )
        return true
      }
      view.dispatch(toggleStored(state, range.mark))
      return true
    }
    case "Backspace":
    case "Delete": {
      if (marker.kind === "prefix") return deletePrefix(view)
      if (range === undefined) return false
      view.dispatch(state.tr.removeMark(range.from, range.to, range.mark))
      return true
    }
  }
}

/**
 * What the revealed wikilinks still need and nobody asked for yet: their targets' titles, and the
 * headings of docs they link a heading of.
 */
const toLoad = (state: EditorState, asked: ReadonlySet<string>) => {
  const plugin = livePreviewKey.getState(state)
  const titles = new Set<string>()
  const anchors = new Set<string>()
  if (plugin === undefined || !isRevealing(state)) return { titles, anchors }
  for (const start of revealedBlocks(state, plugin.editing)) {
    state.doc.resolve(start).parent.forEach((child) => {
      const { targetId, targetType, anchor } = child.attrs
      if (child.type.name !== "wikilink" || typeof targetId !== "string") return
      if (!asked.has(`title:${targetId}`)) titles.add(targetId)
      if (
        targetType === "doc" &&
        targetId !== plugin.docId &&
        typeof anchor === "string" &&
        !anchor.startsWith("^") &&
        !asked.has(`anchors:${targetId}`)
      ) {
        anchors.add(targetId)
      }
    })
  }
  return { titles, anchors }
}

export interface LivePreviewOptions {
  /** The doc being edited: links to its own headings read them from the editor. */
  readonly docId: string | null
  /** Another doc's headings and blocks, to show a heading link by its text. */
  readonly loadAnchors: (docId: string) => Promise<ReadonlyArray<DocAnchor>>
  /**
   * A link target's current title as a wikilink names it (a task by its key), or `null` when the
   * viewer may not see it: such a link keeps its chip and offers no source.
   */
  readonly loadTitle: (entityId: string) => Promise<string | null>
}

/**
 * Obsidian-style live preview for the docs editor: the textblock holding the caret shows the
 * Markdown of its formatting as widgets (`**`, `*`, `~~`, `==`, `<u>`, backticks, `[text](url)`,
 * `#`s, `> `, `[[Title#Heading|alias]]`, `$…$`), hidden again once the caret or the focus leaves.
 * The syntax is edited as text: the arrow keys step over each marker (moving in or out of the
 * mark, so typing continues on that side), Backspace/Delete next to a marker remove the
 * formatting (or a heading level, or the quote), and stepping into a link's destination or a
 * wikilink opens an inline source field (Enter or an arrow past the end commits, Escape cancels).
 * Heading links show and take the heading's text; the stored anchor stays the heading's id.
 * Revealing writes nothing to the document; only edits do, as ordinary undoable transactions.
 */
export const LivePreview = Extension.create<LivePreviewOptions>({
  name: "livePreview",
  priority: 1000,

  addOptions() {
    return { docId: null, loadAnchors: async () => [], loadTitle: async () => null }
  },

  addProseMirrorPlugins() {
    const { docId, loadAnchors, loadTitle } = this.options
    const focusChanged = (view: EditorView, focused: boolean) => {
      if (livePreviewKey.getState(view.state)?.focused !== focused) {
        view.dispatch(view.state.tr.setMeta(livePreviewKey, { focused } satisfies Meta))
      }
      return false
    }
    return [
      new Plugin<RevealState>({
        key: livePreviewKey,
        state: {
          init: () => ({
            focused: false,
            editing: null,
            docId,
            anchors: new Map(),
            titles: new Map(),
          }),
          apply: (tr, value) => {
            const meta = tr.getMeta(livePreviewKey) as Meta | undefined
            const editing = mapEditing(value.editing, tr)
            const focused = meta?.focused ?? value.focused
            const next = meta?.editing === undefined ? editing : meta.editing
            if (meta?.anchors !== undefined) {
              const anchors = new Map(value.anchors).set(...meta.anchors)
              return { ...value, focused, editing: next, anchors }
            }
            if (meta?.titles !== undefined) {
              const titles = new Map(value.titles).set(...meta.titles)
              return { ...value, focused, editing: next, titles }
            }
            return focused === value.focused && next === value.editing
              ? value
              : { ...value, focused, editing: next }
          },
        },
        view: (view) => {
          if (view.hasFocus()) queueMicrotask(() => focusChanged(view, true))
          const asked = new Set<string>()
          let destroyed = false
          return {
            update: () => {
              // Each time the editor is left, the next reveal asks again (answered from the query
              // cache while fresh), so renames show up; what is known stays shown meanwhile.
              if (livePreviewKey.getState(view.state)?.focused === false) asked.clear()
              const wanted = toLoad(view.state, asked)
              const publish = (meta: Meta) => {
                if (!destroyed) view.dispatch(view.state.tr.setMeta(livePreviewKey, meta))
              }
              for (const target of wanted.titles) {
                asked.add(`title:${target}`)
                void loadTitle(target)
                  .catch(() => null)
                  .then((title) => publish({ titles: [target, title] }))
              }
              for (const target of wanted.anchors) {
                asked.add(`anchors:${target}`)
                void loadAnchors(target)
                  .catch((): ReadonlyArray<DocAnchor> => [])
                  .then((list) => {
                    const texts = new Map(
                      list
                        .filter((anchor) => anchor.kind === "heading")
                        .map((anchor) => [anchor.anchorId, anchor.text]),
                    )
                    publish({ anchors: [target, texts] })
                  })
              }
            },
            destroy: () => {
              destroyed = true
            },
          }
        },
        props: {
          decorations: decorate,
          handleKeyDown: (view, event) => {
            if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false
            // Keys belong to an input method while it composes (229: "Process").
            if (event.isComposing || event.keyCode === 229) return false
            const { key } = event
            if (
              key !== "ArrowLeft" &&
              key !== "ArrowRight" &&
              key !== "Backspace" &&
              key !== "Delete"
            ) {
              return false
            }
            return handleKey(view, key)
          },
          handleDOMEvents: {
            focus: (view) => focusChanged(view, view.editable),
            blur: (view, event) => {
              // Focus moving into a source field inside the editor keeps the syntax shown.
              const into = event.relatedTarget
              if (into instanceof Node && view.dom.contains(into)) return false
              return focusChanged(view, false)
            },
          },
        },
      }),
    ]
  },
})
