import { EditorContent, useEditor } from "@tiptap/react"
import { baseExtensions } from "../docs/editor-extensions.ts"
import type { JSONContent } from "@tiptap/react"
import type { RichDoc } from "@audit/domain/tasks/schema"
import { emptyDoc } from "./rich-text.ts"
import { MentionShortcuts } from "../mentions/mention-shortcuts.ts"
import { MentionPickerMenu, useMentionPicker } from "../mentions/mention-picker-menu.tsx"
import { RichToolbar } from "../editor/rich-toolbar.tsx"
import { useLinkNavigation } from "../editor/link-navigation.ts"

interface RichEditorProps {
  readonly value: RichDoc | null
  readonly label: string
  readonly onChange?: (doc: RichDoc) => void
}

/**
 * Tiptap editor for task and event descriptions and comments, with a minimal keyboard-operable
 * toolbar. Content is read once at mount. Read-only text renders with `RichText` instead.
 */
export function RichEditor({ value, label, onChange }: RichEditorProps) {
  const picker = useMentionPicker()
  const links = useLinkNavigation()
  const editor = useEditor({
    extensions: [...baseExtensions, picker.extension, MentionShortcuts, links],
    content: (value ?? emptyDoc) as JSONContent,
    immediatelyRender: false,
    editorProps: {
      attributes: {
        role: "textbox",
        "aria-multiline": "true",
        "aria-label": label,
        class: "rich-text min-h-16 px-3 py-2 text-sm focus:outline-none",
      },
    },
    onUpdate: ({ editor: instance }) => {
      if (onChange === undefined) return
      const doc: RichDoc = { ...instance.getJSON() }
      onChange(doc)
    },
  })

  if (editor === null) return null

  return (
    <div className="rounded-md border bg-background focus-within:ring-2 focus-within:ring-ring">
      <MentionPickerMenu picker={picker} />
      <RichToolbar editor={editor} label={label} />
      <EditorContent editor={editor} />
    </div>
  )
}
