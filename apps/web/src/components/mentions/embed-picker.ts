import { createPickerExtension, type PickerExtension, type WikilinkItem } from "./mention-picker.ts"

/**
 * Opens on `![[` with the `[[` picker's rows (docs, their headings and blocks, tasks, people,
 * channels, events); a choice becomes an `embed` node. The alias has no place in an embed.
 */
export const EmbedPicker: PickerExtension<WikilinkItem> = createPickerExtension<WikilinkItem>({
  name: "embedPicker",
  char: "![[",
  allowSpaces: true,
  allowedPrefixes: null,
  allow: (text) => !text.includes("]]"),
  block: true,
  node: ({ targetType, targetId, anchor, title }) => ({
    type: "embed",
    attrs: { targetType, targetId, anchor, title },
  }),
})
