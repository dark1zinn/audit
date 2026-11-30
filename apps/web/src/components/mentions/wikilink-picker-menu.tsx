import { useLingui } from "@lingui/react/macro"
import { keepPreviousData, useQuery } from "@tanstack/react-query"
import type { Editor } from "@tiptap/core"
import { useEffect, useEffectEvent, useRef, useState } from "react"
import { toast } from "sonner"
import type { DocAnchor } from "@audit/domain/docs/schema"
import type { DocId } from "@audit/domain/ids"
import type { WikilinkTarget } from "@audit/editor/extensions"
import { extractAnchors } from "@audit/editor/links"
import { docSwitchQuery, quickFindQuery, searchResultsQuery } from "../../lib/search.ts"
import { anchorsQuery } from "../docs/queries.ts"
import {
  WikilinkPicker,
  type PickerExtension,
  type PickerTrigger,
  type WikilinkItem,
} from "./mention-picker.ts"
import { usePopupPlacement } from "./popup-position.ts"
import { parseWikilinkQuery } from "./wikilink-query.ts"

/** What a row links to: an entity type, or a heading or block of a doc. */
export type WikilinkRowKind = WikilinkTarget | "heading" | "block"

/** One row of the menu: a link target, or the offer to create a doc named after the query. */
export type WikilinkRow =
  | {
      readonly kind: "target"
      readonly item: WikilinkItem
      readonly label: string
      readonly type: WikilinkRowKind
    }
  | { readonly kind: "create"; readonly title: string }

/** Search result types a wikilink can point at. */
const LINKABLE: ReadonlyArray<string> = ["doc", "task", "user", "channel", "event"]
/** Files are linkable only where the picker lists them (`![[` embeds stored files). */
const isLinkable = (type: string, files: boolean): type is WikilinkTarget =>
  LINKABLE.includes(type) || (files && type === "file")

const ANCHOR_ROWS = 20
const ALIAS_ROWS = 5

export interface WikilinkPickerOptions {
  /** The doc being edited: `[[#^` and `[[<its title>#` list its headings and blocks live. */
  readonly docId: DocId
  readonly docTitle: string
  /** The live editor, read for the current doc's anchors (unsaved ones included). */
  readonly editor: () => Editor | null
  /** Creates a doc titled `title` for the "Create doc" row; resolves to its id and title. */
  readonly onCreateDoc: (title: string) => Promise<{ readonly id: string; readonly title: string }>
  /** The trigger extension the hook drives; default `WikilinkPicker` (`![[` passes its own). */
  readonly picker?: PickerExtension<WikilinkItem>
  /** Lists stored files the caller can see too (the `![[` picker). Default false. */
  readonly files?: boolean
}

export interface WikilinkPickerState {
  readonly extension: PickerExtension<WikilinkItem>
  readonly trigger: PickerTrigger<WikilinkItem> | null
  readonly rows: ReadonlyArray<WikilinkRow>
  readonly active: number
  readonly loading: boolean
  readonly select: (row: WikilinkRow) => void
}

const matches = (text: string, needle: string) => text.toLowerCase().includes(needle.toLowerCase())

/**
 * Owns one editor's `[[` picker. `[[text` lists docs, tasks, people, channels and events the
 * caller can see (search is permission-filtered), plus "Create doc"; `[[@text` lists people and
 * `[[~text` channels; `[[Doc#text` lists the doc's headings and `[[Doc#^text` its blocks (from
 * `doc_anchors`, read with the caller's access); `[[#text` and `[[#^text` list the current doc's
 * headings and blocks from the live editor. `|alias` sets the alias.
 */
export function useWikilinkPicker(options: WikilinkPickerOptions): WikilinkPickerState {
  const { t } = useLingui()
  const { docId, docTitle, editor, onCreateDoc, picker = WikilinkPicker, files = false } = options
  const [trigger, setTrigger] = useState<PickerTrigger<WikilinkItem> | null>(null)
  const [index, setIndex] = useState(0)
  const keyHandler = useRef<(event: KeyboardEvent) => boolean>(() => false)
  // The newest trigger, read after an async create: the user may have kept typing meanwhile.
  const latest = useRef<PickerTrigger<WikilinkItem> | null>(null)
  const onTrigger = useEffectEvent((next: PickerTrigger<WikilinkItem> | null) => {
    latest.current = next
    setTrigger(next)
    setIndex(0)
  })
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => keyHandler.current(event))
  const extension = picker.configure({ onTrigger, onKeyDown })

  const open = trigger !== null
  const parsed = parseWikilinkQuery(trigger?.query ?? "")
  const alias = parsed.alias
  const searchText = parsed.kind === "search" ? parsed.text : ""
  const anchorDoc = parsed.kind === "anchor" ? parsed.doc : ""
  const inCurrentDoc =
    parsed.kind === "anchor" &&
    (anchorDoc === "" || anchorDoc.toLowerCase() === docTitle.toLowerCase())

  const found = useQuery({
    ...quickFindQuery(searchText),
    enabled: open && parsed.kind === "search",
    placeholderData: keepPreviousData,
  })
  // Docs known by another name: the switcher's alias matches (permission-filtered).
  const aliased = useQuery({
    ...docSwitchQuery(searchText),
    enabled: open && parsed.kind === "search" && searchText !== "",
    placeholderData: keepPreviousData,
  })
  // `[[@` and `[[~` search one type: people or channels.
  const typed = parsed.kind === "people" || parsed.kind === "channel"
  const people = useQuery({
    ...searchResultsQuery({
      q: typed ? parsed.text : "",
      types: parsed.kind === "channel" ? "channel" : "user",
      limit: 10,
    }),
    enabled: open && typed,
    placeholderData: keepPreviousData,
  })
  const docs = useQuery({
    ...searchResultsQuery({ q: anchorDoc, types: "doc", limit: 10 }),
    enabled: open && parsed.kind === "anchor" && !inCurrentDoc,
  })
  // The doc named before `#`: an exact title match, else the best hit.
  const anchorTarget =
    docs.data?.hits.find((hit) => hit.title.toLowerCase() === anchorDoc.toLowerCase()) ??
    docs.data?.hits[0]
  const stored = useQuery({
    ...anchorsQuery((anchorTarget?.entityId ?? docId) as DocId),
    enabled: open && parsed.kind === "anchor" && !inCurrentDoc && anchorTarget !== undefined,
  })

  const anchorRows = (): ReadonlyArray<WikilinkRow> => {
    if (parsed.kind !== "anchor") return []
    const target = inCurrentDoc
      ? { id: docId as string, title: docTitle }
      : anchorTarget === undefined
        ? undefined
        : { id: anchorTarget.entityId as string, title: anchorTarget.title }
    if (target === undefined) return []
    const live = editor()
    const anchors: ReadonlyArray<DocAnchor> = inCurrentDoc
      ? live === null
        ? []
        : extractAnchors(live.getJSON())
      : (stored.data ?? [])
    const kind = parsed.block ? "block" : "heading"
    return anchors
      .filter((anchor) => anchor.kind === kind && matches(anchor.text, parsed.text))
      .slice(0, ANCHOR_ROWS)
      .map((anchor) => ({
        kind: "target",
        type: kind,
        label: anchor.text === "" ? `^${anchor.anchorId}` : anchor.text,
        item: {
          targetType: "doc",
          targetId: target.id,
          title: target.title,
          anchor: parsed.block ? `^${anchor.anchorId}` : anchor.anchorId,
          alias,
        },
      }))
  }

  const hits =
    parsed.kind === "search" ? (found.data ?? []) : typed ? (people.data?.hits ?? []) : []
  const targetRows: ReadonlyArray<WikilinkRow> = hits.flatMap((hit) =>
    isLinkable(hit.type, files)
      ? [
          {
            kind: "target" as const,
            type: hit.type,
            label: hit.title,
            item: {
              targetType: hit.type,
              targetId: hit.entityId,
              title: hit.title,
              anchor: null,
              alias,
            },
          },
        ]
      : [],
  )
  const aliasRows: ReadonlyArray<WikilinkRow> =
    parsed.kind === "search" && searchText !== ""
      ? (aliased.data ?? [])
          // One row per doc, and none for a doc already listed by its title.
          .filter(
            (hit, at, all) =>
              hit.match === "alias" &&
              !hits.some((listed) => listed.entityId === hit.docId) &&
              all.findIndex((other) => other.match === "alias" && other.docId === hit.docId) === at,
          )
          .slice(0, ALIAS_ROWS)
          .map((hit) => ({
            kind: "target" as const,
            type: "doc" as const,
            label: `${hit.text} (${hit.title})`,
            // Linked by its real title; the alias typed is what the link shows.
            item: {
              targetType: "doc" as const,
              targetId: hit.docId,
              title: hit.title,
              anchor: null,
              alias: alias ?? hit.text,
            },
          }))
      : []
  const wanted = searchText.toLowerCase()
  const exists =
    hits.some((hit) => hit.type === "doc" && hit.title.toLowerCase() === wanted) ||
    (aliased.data ?? []).some((hit) => hit.match === "alias" && hit.text.toLowerCase() === wanted)
  const rows: ReadonlyArray<WikilinkRow> = [
    ...targetRows,
    ...aliasRows,
    ...anchorRows(),
    ...(parsed.kind === "search" && searchText !== "" && !exists
      ? [{ kind: "create" as const, title: searchText }]
      : []),
  ]
  const active = Math.min(index, Math.max(rows.length - 1, 0))
  const loading =
    parsed.kind === "search"
      ? found.isPending
      : typed
        ? people.isPending
        : parsed.kind === "anchor" && !inCurrentDoc
          ? docs.isPending || (anchorTarget !== undefined && stored.isPending)
          : false

  const select = (row: WikilinkRow) => {
    if (row.kind === "target") {
      latest.current?.insert(row.item)
      return
    }
    void onCreateDoc(row.title).then(
      (doc) =>
        latest.current?.insert({
          targetType: "doc",
          targetId: doc.id,
          title: doc.title,
          anchor: null,
          alias,
        }),
      () => toast.error(t`Could not create the doc`),
    )
  }

  const handleKey = (event: KeyboardEvent): boolean => {
    if (trigger === null || rows.length === 0) return false
    if (event.key === "ArrowDown") {
      setIndex((active + 1) % rows.length)
      return true
    }
    if (event.key === "ArrowUp") {
      setIndex((active - 1 + rows.length) % rows.length)
      return true
    }
    if (event.key === "Enter" || event.key === "Tab") {
      const row = rows[active]
      if (row !== undefined) select(row)
      return true
    }
    return false
  }

  useEffect(() => {
    keyHandler.current = handleKey
  })

  return { extension, trigger, rows, active, loading, select }
}

/** The `[[` menu: link targets with their type, or a doc's headings and blocks. */
export function WikilinkPickerMenu({ picker }: { readonly picker: WikilinkPickerState }) {
  const { t } = useLingui()
  const { trigger, rows, active, loading, select } = picker
  const { ref, placement } = usePopupPlacement(trigger?.rect ?? null, rows.length)

  if (trigger === null) return null

  const typeLabel: Record<WikilinkRowKind, string> = {
    doc: t`Doc`,
    task: t`Task`,
    user: t`Person`,
    channel: t`Channel`,
    event: t`Event`,
    file: t`File`,
    heading: t`Heading`,
    block: t`Block`,
  }

  return (
    <div
      ref={ref}
      className="fixed z-50 flex w-80 flex-col overflow-hidden rounded-md border bg-popover text-sm shadow-md"
      style={
        placement === null
          ? undefined
          : { top: placement.top, left: placement.left, maxHeight: placement.maxHeight }
      }
    >
      <ul aria-label={t`Link`} className="min-h-0 max-h-64 flex-1 overflow-y-auto p-1">
        {rows.map((row, position) => {
          const key =
            row.kind === "target"
              ? `${row.item.targetType}:${row.item.targetId}:${row.item.anchor ?? ""}`
              : "create"
          const current = position === active
          return (
            <li key={key}>
              <button
                type="button"
                aria-current={current}
                className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded px-2 py-1 text-start focus-visible:ring-2 focus-visible:ring-ring ${current ? "bg-accent" : ""}`}
                onMouseDown={(event) => {
                  event.preventDefault()
                  select(row)
                }}
              >
                {row.kind === "target" ? (
                  <>
                    <span className="truncate">{row.label}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {typeLabel[row.type]}
                    </span>
                  </>
                ) : (
                  <span className="truncate">{t`Create doc “${row.title}”`}</span>
                )}
              </button>
            </li>
          )
        })}
        {rows.length === 0 ? (
          <li className="px-2 py-1 text-muted-foreground">
            {loading ? t`Searching…` : t`No matches`}
          </li>
        ) : null}
      </ul>
    </div>
  )
}
