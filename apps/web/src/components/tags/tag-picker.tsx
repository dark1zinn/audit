import { useLingui } from "@lingui/react/macro"
import { keepPreviousData, useQuery } from "@tanstack/react-query"
import { useEffect, useEffectEvent, useRef, useState } from "react"
import { isTagPath } from "@audit/editor/sanitize"
import {
  createPickerExtension,
  type PickerExtension,
  type PickerTrigger,
} from "../mentions/mention-picker.ts"
import { usePopupPlacement } from "../mentions/popup-position.ts"
import { tagSuggestQuery } from "./queries.ts"

/** Characters a typed tag may hold, after its `#`. */
const TYPED_TAG = /^#[\p{L}\p{N}_/-]+$/u

/**
 * Opens once `#` and a first tag character are typed after a space or at the start of a line (so
 * `#` alone, `# ` headings and `##` stay text), and closes on any other character. A choice
 * becomes a `tag` node.
 */
export const TagPicker: PickerExtension<string> = createPickerExtension<string>({
  name: "tagPicker",
  char: "#",
  allowSpaces: false,
  allow: (text) => TYPED_TAG.test(text),
  node: (path) => ({ type: "tag", attrs: { path } }),
})

export interface TagPickerState {
  readonly extension: PickerExtension<string>
  readonly trigger: PickerTrigger<string> | null
  /** Existing tags matching what was typed, then the typed tag itself when it is new. */
  readonly rows: ReadonlyArray<{ readonly path: string; readonly isNew: boolean }>
  readonly active: number
  readonly select: (path: string) => void
}

/** Owns one editor's `#` tag autocomplete: the extension, the open trigger and the menu rows. */
export function useTagPicker(): TagPickerState {
  const [trigger, setTrigger] = useState<PickerTrigger<string> | null>(null)
  const [index, setIndex] = useState(0)
  const keyHandler = useRef<(event: KeyboardEvent) => boolean>(() => false)
  const onTrigger = useEffectEvent((next: PickerTrigger<string> | null) => {
    setTrigger(next)
    setIndex(0)
  })
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => keyHandler.current(event))
  const extension = TagPicker.configure({ onTrigger, onKeyDown })

  const typed = (trigger?.query ?? "").toLowerCase()
  const suggestions = useQuery({
    ...tagSuggestQuery(typed),
    enabled: trigger !== null && typed !== "",
    placeholderData: keepPreviousData,
  })
  const existing = suggestions.data ?? []
  const rows = [
    ...existing.map((path) => ({ path, isNew: false })),
    ...(isTagPath(typed) && !existing.includes(typed) ? [{ path: typed, isNew: true }] : []),
  ]
  const active = Math.min(index, Math.max(rows.length - 1, 0))
  const select = (path: string) => trigger?.insert(path)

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
      if (row !== undefined) select(row.path)
      return true
    }
    return false
  }

  useEffect(() => {
    keyHandler.current = handleKey
  })

  return { extension, trigger, rows, active, select }
}

/** The `#` autocomplete menu: tags already in use (that the reader can see), then a new one. */
export function TagPickerMenu({ picker }: { readonly picker: TagPickerState }) {
  const { t } = useLingui()
  const { trigger, rows, active, select } = picker
  const { ref, placement } = usePopupPlacement(trigger?.rect ?? null, rows.length)

  if (trigger === null || rows.length === 0) return null

  return (
    <div
      ref={ref}
      className="fixed z-50 flex w-72 flex-col overflow-hidden rounded-md border bg-popover text-sm shadow-md"
      style={
        placement === null
          ? undefined
          : { top: placement.top, left: placement.left, maxHeight: placement.maxHeight }
      }
    >
      <ul aria-label={t`Tags`} className="min-h-0 max-h-64 flex-1 overflow-y-auto p-1">
        {rows.map((row, position) => {
          const current = position === active
          return (
            <li key={row.path}>
              <button
                type="button"
                aria-current={current}
                className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded px-2 py-1 text-start focus-visible:ring-2 focus-visible:ring-ring ${current ? "bg-accent" : ""}`}
                onMouseDown={(event) => {
                  event.preventDefault()
                  select(row.path)
                }}
              >
                <span className="truncate">#{row.path}</span>
                {row.isNew ? (
                  <span className="shrink-0 text-xs text-muted-foreground">{t`New tag`}</span>
                ) : null}
              </button>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
