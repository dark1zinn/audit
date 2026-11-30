import { Extension, type Editor, type Range } from "@tiptap/core"
import Suggestion, { type SuggestionProps } from "@tiptap/suggestion"
import { PluginKey } from "@tiptap/pm/state"

/** One entry of the `/` menu. `run` replaces the typed `/query` range with its content. */
export interface SlashItem {
  readonly key: string
  readonly title: string
  readonly keywords: ReadonlyArray<string>
  readonly run: (editor: Editor, range: Range) => void
}

/** What the React menu renders. `select` runs an item; `null` means the menu is closed. */
export interface SlashState {
  readonly items: ReadonlyArray<SlashItem>
  readonly index: number
  /** The list is being recomputed for a new query; `items` still holds the previous list. */
  readonly loading: boolean
  readonly rect: DOMRect | null
  readonly select: (item: SlashItem) => void
}

interface SlashStorage {
  items: ReadonlyArray<SlashItem>
}

declare module "@tiptap/core" {
  interface Storage {
    slashCommand: SlashStorage
  }
}

interface SlashOptions {
  readonly onState: (state: SlashState | null) => void
}

/**
 * The menu scrolls, so it lists every matching command; the cap only bounds a pathological list.
 * (A cap below the editor's own command count hid its last commands until you typed a query.)
 */
export const MAX_ITEMS = 50

const matches = (item: SlashItem, query: string) => {
  const needle = query.toLowerCase()
  return (
    item.title.toLowerCase().includes(needle) ||
    item.keywords.some((keyword) => keyword.includes(needle))
  )
}

/** Opens the slash menu on `/` at the start of a line or after a space. */
export const SlashCommand = Extension.create<SlashOptions, SlashStorage>({
  name: "slashCommand",

  addOptions() {
    return { onState: () => undefined }
  },

  addStorage() {
    return { items: [] }
  },

  addProseMirrorPlugins() {
    const { onState } = this.options
    const storage = this.storage
    return [
      Suggestion<SlashItem, SlashItem>({
        pluginKey: new PluginKey("slashCommand"),
        editor: this.editor,
        char: "/",
        allowSpaces: false,
        startOfLine: false,
        items: ({ query }) =>
          storage.items.filter((item) => matches(item, query)).slice(0, MAX_ITEMS),
        command: ({ editor, range, props }) => props.run(editor, range),
        render: () => {
          let latest: SuggestionProps<SlashItem, SlashItem> | null = null
          // The suggestion reports every query change twice: first loading with no items, then
          // with the new list. The menu keeps the last list meanwhile, and keeps the highlighted
          // command (by key) while it is still listed.
          let items: ReadonlyArray<SlashItem> = []
          let selected: string | null = null
          const indexOfSelected = () =>
            Math.max(
              items.findIndex((item) => item.key === selected),
              0,
            )
          const publish = (props: SuggestionProps<SlashItem, SlashItem>) => {
            latest = props
            if (!props.loading) items = props.items
            const index = indexOfSelected()
            selected = items[index]?.key ?? null
            onState({
              items,
              index,
              loading: props.loading,
              rect: props.clientRect?.() ?? null,
              select: (item) => props.command(item),
            })
          }
          const step = (delta: number) => {
            if (latest === null || items.length === 0) return false
            selected = items[(indexOfSelected() + delta + items.length) % items.length]?.key ?? null
            publish(latest)
            return true
          }
          return {
            onStart: (props) => {
              items = []
              selected = null
              publish(props)
            },
            onUpdate: publish,
            onKeyDown: ({ event }) => {
              if (event.key === "ArrowDown") return step(1)
              if (event.key === "ArrowUp") return step(-1)
              if (event.key === "Enter" && latest !== null && items.length > 0) {
                const item = items[indexOfSelected()]
                if (item !== undefined) latest.command(item)
                return true
              }
              return false
            },
            onExit: () => {
              latest = null
              items = []
              selected = null
              onState(null)
            },
          }
        },
      }),
    ]
  },
})
