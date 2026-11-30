import { useSyncExternalStore } from "react"
import type { DocId } from "@audit/domain/ids"

export const MAX_TABS = 12
const STORAGE_KEY = "audit.docTabs"

export interface DocTab {
  readonly id: DocId
  readonly projectKey: string | null
  /** Reading mode is per tab; writers start in editing, read-only users are always in reading. */
  readonly reading: boolean
  /**
   * Source mode (the doc's Markdown in CodeMirror) instead of live preview. Shown only while the
   * workspace and the person both allow it; reading mode wins over it.
   */
  readonly source?: boolean
  /** Monotonic activation stamp; the smallest value is evicted when the cap is reached. */
  readonly lastActive: number
}

export interface DocTabsState {
  readonly tabs: ReadonlyArray<DocTab>
  /**
   * The tab shown in the right pane of the split, restored when the docs page opens again.
   * Always one of `tabs`; closing that tab ends the split.
   */
  readonly split: DocId | null
  /**
   * A doc about to open in place of the tab `from` (a link or the quick switcher opening in the
   * current tab). The docs page opens the doc once the route has moved to it, which applies the
   * replacement, so the tab swap can never run ahead of the navigation. Not stored.
   */
  readonly pendingReplace?: PendingReplace | null
}

export interface PendingReplace {
  readonly from: DocId | null
  readonly to: DocId
}

export const EMPTY_TABS: DocTabsState = { tabs: [], split: null }

const replace = (state: DocTabsState, tabs: ReadonlyArray<DocTab>): DocTabsState => ({
  tabs,
  split: tabs.some((tab) => tab.id === state.split) ? state.split : null,
  pendingReplace: state.pendingReplace ?? null,
})

/** Shows `id` in the split's right pane (it must be an open tab), or ends the split with `null`. */
export const setSplitIn = (state: DocTabsState, id: DocId | null): DocTabsState =>
  id === null || state.tabs.some((tab) => tab.id === id) ? { ...state, split: id } : state

/** Asks that the next opening of `to` take the slot of the tab `from` (see `pendingReplace`). */
export const requestReplaceIn = (
  state: DocTabsState,
  from: DocId | null,
  to: DocId,
): DocTabsState => ({ ...state, pendingReplace: { from, to } })

/**
 * Opens a tab, or activates it when it is already open. Evicts the least recently active tab at the
 * cap. Opening the doc a replacement was requested for applies that replacement instead.
 */
export const openTabIn = (
  state: DocTabsState,
  tab: { readonly id: DocId; readonly projectKey: string | null; readonly reading?: boolean },
  now: number,
): DocTabsState => {
  const pending = state.pendingReplace ?? null
  if (pending !== null && pending.to === tab.id) {
    return replaceTabIn({ ...state, pendingReplace: null }, pending.from, tab, now)
  }
  const existing = state.tabs.find((candidate) => candidate.id === tab.id)
  if (existing !== undefined) {
    return replace(
      state,
      state.tabs.map((candidate) =>
        candidate.id === tab.id ? { ...candidate, lastActive: now } : candidate,
      ),
    )
  }
  const kept =
    state.tabs.length >= MAX_TABS
      ? state.tabs.filter((candidate) => candidate.id !== leastRecent(state.tabs)?.id)
      : state.tabs
  return replace(state, [
    ...kept,
    { id: tab.id, projectKey: tab.projectKey, reading: tab.reading ?? false, lastActive: now },
  ])
}

const leastRecent = (tabs: ReadonlyArray<DocTab>): DocTab | undefined =>
  tabs.reduce<DocTab | undefined>(
    (min, tab) => (min === undefined || tab.lastActive < min.lastActive ? tab : min),
    undefined,
  )

export const closeTabIn = (state: DocTabsState, id: DocId): DocTabsState =>
  replace(
    state,
    state.tabs.filter((tab) => tab.id !== id),
  )

/**
 * Opens `tab` in place of the tab `fromId` (same slot, reading mode reset), the way a link opens
 * in the current tab. A target that is already open is activated instead; without a `fromId` tab
 * this is `openTabIn`.
 */
export const replaceTabIn = (
  state: DocTabsState,
  fromId: DocId | null,
  tab: { readonly id: DocId; readonly projectKey: string | null },
  now: number,
): DocTabsState => {
  const index = state.tabs.findIndex((candidate) => candidate.id === fromId)
  if (index < 0 || state.tabs.some((candidate) => candidate.id === tab.id)) {
    return openTabIn(state, tab, now)
  }
  return replace(
    state,
    state.tabs.map((candidate, at) =>
      at === index
        ? { id: tab.id, projectKey: tab.projectKey, reading: false, lastActive: now }
        : candidate,
    ),
  )
}

/** Moves a tab to `toIndex`, clamped to the bounds of the list. */
export const moveTabIn = (state: DocTabsState, id: DocId, toIndex: number): DocTabsState => {
  const from = state.tabs.findIndex((tab) => tab.id === id)
  if (from < 0) return state
  const next = [...state.tabs]
  const [moved] = next.splice(from, 1)
  if (moved === undefined) return state
  next.splice(Math.max(0, Math.min(toIndex, next.length)), 0, moved)
  return replace(state, next)
}

export const activateIn = (state: DocTabsState, id: DocId, now: number): DocTabsState =>
  replace(
    state,
    state.tabs.map((tab) => (tab.id === id ? { ...tab, lastActive: now } : tab)),
  )

export const setReadingIn = (state: DocTabsState, id: DocId, reading: boolean): DocTabsState =>
  replace(
    state,
    state.tabs.map((tab) => (tab.id === id ? { ...tab, reading } : tab)),
  )

/** Turns source mode on or off for one tab; turning it on leaves reading mode. */
export const setSourceIn = (state: DocTabsState, id: DocId, source: boolean): DocTabsState =>
  replace(
    state,
    state.tabs.map((tab) =>
      tab.id === id ? { ...tab, source, reading: source ? false : tab.reading } : tab,
    ),
  )

/** Returns every source-mode tab to live preview (the workspace switch was turned off). */
export const clearSourceIn = (state: DocTabsState): DocTabsState =>
  state.tabs.some((tab) => tab.source === true)
    ? replace(
        state,
        state.tabs.map((tab) => ({ ...tab, source: false })),
      )
    : state

/** Where focus goes after closing `id`: the right neighbour, else the left, else `null` (the index). */
export const neighbourAfterClose = (tabs: ReadonlyArray<DocTab>, id: DocId): DocId | null => {
  const index = tabs.findIndex((tab) => tab.id === id)
  if (index < 0) return null
  return tabs[index + 1]?.id ?? tabs[index - 1]?.id ?? null
}

const isTab = (value: unknown): value is DocTab => {
  if (typeof value !== "object" || value === null) return false
  const tab = value as Record<string, unknown>
  return (
    typeof tab.id === "string" &&
    (typeof tab.projectKey === "string" || tab.projectKey === null) &&
    typeof tab.reading === "boolean" &&
    (tab.source === undefined || typeof tab.source === "boolean") &&
    typeof tab.lastActive === "number"
  )
}

/** Parses the stored value; anything malformed becomes an empty tab list. */
export const parseTabs = (raw: string | null): DocTabsState => {
  if (raw === null) return EMPTY_TABS
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== "object" || parsed === null) return EMPTY_TABS
    if (!("tabs" in parsed) || !Array.isArray(parsed.tabs)) return EMPTY_TABS
    const tabs = parsed.tabs
      .filter(isTab)
      .map((tab) => ({ ...tab, id: tab.id as DocId }))
      .slice(0, MAX_TABS)
    const split = "split" in parsed && typeof parsed.split === "string" ? parsed.split : null
    return { tabs, split: tabs.some((tab) => tab.id === split) ? (split as DocId) : null }
  } catch {
    return EMPTY_TABS
  }
}

const readStored = (): DocTabsState =>
  typeof localStorage === "undefined" ? EMPTY_TABS : parseTabs(localStorage.getItem(STORAGE_KEY))

let state: DocTabsState | null = null
const listeners = new Set<() => void>()
let clock = 0

const current = (): DocTabsState => {
  state ??= readStored()
  return state
}

const commit = (next: DocTabsState) => {
  state = next
  if (typeof localStorage !== "undefined") {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ tabs: next.tabs, split: next.split }))
  }
  for (const listener of listeners) listener()
}

const stamp = () => {
  clock = Math.max(clock + 1, Date.now())
  return clock
}

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export const openTab = (tab: {
  readonly id: DocId
  readonly projectKey: string | null
  readonly reading?: boolean
}) => commit(openTabIn(current(), tab, stamp()))

export const closeTab = (id: DocId) => commit(closeTabIn(current(), id))

/**
 * Opens `to` in place of the tab `fromId` once the docs page shows it: call before navigating to
 * `to`, whose opening by the docs page then takes the slot (see `pendingReplace`).
 */
export const requestReplace = (fromId: DocId | null, to: DocId) =>
  commit(requestReplaceIn(current(), fromId, to))

export const moveTab = (id: DocId, toIndex: number) => commit(moveTabIn(current(), id, toIndex))

export const activateTab = (id: DocId) => commit(activateIn(current(), id, stamp()))

export const setTabReading = (id: DocId, reading: boolean) =>
  commit(setReadingIn(current(), id, reading))

export const setTabSource = (id: DocId, source: boolean) =>
  commit(setSourceIn(current(), id, source))

export const clearTabSources = () => {
  const before = current()
  const next = clearSourceIn(before)
  if (next !== before) commit(next)
}

/** Remembers `id` as the split's right pane, or forgets the split with `null`. */
export const setSplitTab = (id: DocId | null) => {
  const next = setSplitIn(current(), id)
  if (next !== current()) commit(next)
}

/** The open tabs, in tab order. Re-renders on every change. */
export const useDocTabs = (): DocTabsState =>
  useSyncExternalStore(subscribe, current, () => EMPTY_TABS)

/**
 * Source-mode edits not yet written to the doc: the text, and the doc's Markdown it was written
 * against (so others' later edits can be merged into it). Kept per doc, beside the tabs and in
 * local storage, so leaving source mode, closing the tab or reloading never loses them; only a
 * save or the person's explicit Discard clears them.
 */
export interface UnsavedSource {
  readonly base: string
  readonly text: string
}

const UNSAVED_KEY = "audit.unsavedSource"

/** Parses the stored value; malformed entries are dropped. */
export const parseUnsaved = (raw: string | null): Readonly<Record<string, UnsavedSource>> => {
  if (raw === null) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== "object" || parsed === null) return {}
    const kept: Record<string, UnsavedSource> = {}
    for (const [id, value] of Object.entries(parsed)) {
      if (
        typeof value === "object" &&
        value !== null &&
        "base" in value &&
        "text" in value &&
        typeof value.base === "string" &&
        typeof value.text === "string"
      ) {
        kept[id] = { base: value.base, text: value.text }
      }
    }
    return kept
  } catch {
    return {}
  }
}

let unsaved: Readonly<Record<string, UnsavedSource>> | null = null
const unsavedListeners = new Set<() => void>()

const currentUnsaved = () => {
  unsaved ??=
    typeof localStorage === "undefined" ? {} : parseUnsaved(localStorage.getItem(UNSAVED_KEY))
  return unsaved
}

/** Keeps (or with `null`, clears) a doc's unsaved source-mode edits. */
export const setUnsavedSource = (id: DocId, value: UnsavedSource | null) => {
  const { [id]: previous, ...rest } = currentUnsaved()
  if (value === null && previous === undefined) return
  unsaved = value === null ? rest : { ...rest, [id]: value }
  if (typeof localStorage !== "undefined")
    localStorage.setItem(UNSAVED_KEY, JSON.stringify(unsaved))
  for (const listener of unsavedListeners) listener()
}

export const unsavedSourceOf = (id: DocId): UnsavedSource | null => currentUnsaved()[id] ?? null

/** A doc's unsaved source-mode edits, re-rendering when they change. */
export const useUnsavedSource = (id: DocId): UnsavedSource | null =>
  useSyncExternalStore(
    (listener) => {
      unsavedListeners.add(listener)
      return () => {
        unsavedListeners.delete(listener)
      }
    },
    () => unsavedSourceOf(id),
    () => null,
  )
