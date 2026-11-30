import type { NodeViewProps } from "@tiptap/react"
import { NodeViewWrapper, ReactNodeViewRenderer } from "@tiptap/react"
import { Wikilink } from "@audit/editor/extensions"
import { WikilinkChip } from "./wikilink-chip.tsx"

const stringOrNull = (props: NodeViewProps, name: string): string | null => {
  const value: unknown = props.node.attrs[name]
  return typeof value === "string" && value !== "" ? value : null
}

const WikilinkView = (props: NodeViewProps) => (
  <NodeViewWrapper as="span" className="inline">
    <WikilinkChip
      attrs={{
        targetType: stringOrNull(props, "targetType") ?? "doc",
        targetId: stringOrNull(props, "targetId"),
        anchor: stringOrNull(props, "anchor"),
        alias: stringOrNull(props, "alias"),
        title: stringOrNull(props, "title") ?? "",
      }}
    />
  </NodeViewWrapper>
)

/** The shared wikilink node with a React chip view (live title, navigation, create-on-click). */
export const wikilinkNode = Wikilink.extend({
  addNodeView() {
    return ReactNodeViewRenderer(WikilinkView, { as: "span" })
  },
})
