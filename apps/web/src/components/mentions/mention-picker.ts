import { Extension, type JSONContent } from "@tiptap/core"
import Suggestion, { type SuggestionProps } from "@tiptap/suggestion"
import { PluginKey } from "@tiptap/pm/state"
import type { WikilinkTarget } from "@audit/editor/extensions"

/** Mention types the `mention` node carries; the chip resolves the live title from the id. */
export type MentionType = "user" | "team" | "task" | "doc" | "message" | "channel" | "event"

export interface MentionItem {
  readonly id: string
  readonly type: MentionType
  readonly label: string
}

/** The attributes of a `wikilink` node the `[[` picker inserts. */
export interface WikilinkItem {
  readonly targetType: WikilinkTarget
  readonly targetId: string
  /** A heading id, or `^` and a block id. */
  readonly anchor: string | null
  readonly alias: string | null
  /** The target's title when linked; shown until the live title loads, and by portable export. */
  readonly title: string
}

/** An open picker: the text typed after the trigger, where it sits, and how to insert a choice. */
export interface PickerTrigger<Item> {
  readonly query: string
  readonly rect: DOMRect | null
  readonly insert: (item: Item) => void
}

export type MentionTrigger = PickerTrigger<MentionItem>

export interface PickerOptions<Item> {
  readonly onTrigger: (trigger: PickerTrigger<Item> | null) => void
  /** Returns `true` when the picker consumed the key (arrows, Enter, Tab). */
  readonly onKeyDown: (event: KeyboardEvent) => boolean
}

export type PickerExtension<Item> = Extension<PickerOptions<Item>>
export type MentionPickerExtension = PickerExtension<MentionItem>

export interface PickerConfig<Item> {
  /** Extension name; also the ProseMirror plugin key, so it must be unique per editor. */
  readonly name: string
  /** The typed trigger: `@`, or `[[` for wikilinks. */
  readonly char: string
  /** Whether the query may contain spaces. */
  readonly allowSpaces: boolean
  /** Characters allowed right before the trigger. Default: start of text or a space. `null`: any. */
  readonly allowedPrefixes?: string[] | null
  /**
   * Vetoes the match while `text` (trigger plus query) is typed, e.g. once `]]` closes a wikilink;
   * `before` is the character right before the trigger (empty at the start of a block).
   */
  readonly allow?: (text: string, before: string) => boolean
  readonly node: (item: Item) => JSONContent
  /** The node is a block: it replaces the trigger's now-empty paragraph, with no space after it. */
  readonly block?: boolean
}

/**
 * A ProseMirror suggestion that reports the open trigger to a React picker. The picker owns data
 * and keys; inserting a choice writes `config.node(item)` over the typed trigger and query.
 */
export const createPickerExtension = <Item>(config: PickerConfig<Item>): PickerExtension<Item> =>
  Extension.create<PickerOptions<Item>>({
    name: config.name,

    addOptions() {
      return { onTrigger: () => undefined, onKeyDown: () => false }
    },

    addProseMirrorPlugins() {
      const { onTrigger, onKeyDown } = this.options
      return [
        Suggestion<Item, Item>({
          editor: this.editor,
          pluginKey: new PluginKey(config.name),
          char: config.char,
          allowSpaces: config.allowSpaces,
          ...(config.allowedPrefixes === undefined
            ? {}
            : { allowedPrefixes: config.allowedPrefixes }),
          startOfLine: false,
          allow: ({ state, range }) =>
            config.allow?.(
              state.doc.textBetween(range.from, range.to, "\n"),
              state.doc.textBetween(Math.max(range.from - 1, 0), range.from, "\n", "\n"),
            ) ?? true,
          items: () => [],
          command: ({ editor, range, props }) => {
            if (config.block === true) {
              editor.chain().focus().deleteRange(range).insertContent(config.node(props)).run()
              return
            }
            editor
              .chain()
              .focus()
              .insertContentAt(range, [config.node(props), { type: "text", text: " " }])
              .run()
          },
          render: () => {
            const publish = (props: SuggestionProps<Item, Item>) => {
              onTrigger({
                query: props.query,
                rect: props.clientRect?.() ?? null,
                insert: (item) => props.command(item),
              })
            }
            return {
              onStart: publish,
              onUpdate: publish,
              onKeyDown: ({ event }) => onKeyDown(event),
              onExit: () => onTrigger(null),
            }
          },
        }),
      ]
    },
  })

/** Opens on `@` for people, teams, tasks, docs, threads and events. */
export const MentionPicker: MentionPickerExtension = createPickerExtension<MentionItem>({
  name: "mentionPicker",
  char: "@",
  allowSpaces: false,
  node: (item) => ({
    type: "mention",
    attrs: { id: item.id, type: item.type, label: item.label },
  }),
})

/**
 * Opens on `[[` for wikilinks to docs (and their headings and blocks), tasks, people, channels and
 * events. The query may contain spaces, may follow any character but `!` (`![[` embeds), and
 * closes as soon as `]]` is typed. A choice becomes a `wikilink` node.
 */
export const WikilinkPicker: PickerExtension<WikilinkItem> = createPickerExtension<WikilinkItem>({
  name: "wikilinkPicker",
  char: "[[",
  allowSpaces: true,
  allowedPrefixes: null,
  allow: (text, before) => before !== "!" && !text.includes("]]"),
  node: (item) => ({ type: "wikilink", attrs: { ...item } }),
})
