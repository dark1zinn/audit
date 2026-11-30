import { useEffect, useRef, useState } from "react"
import { useLingui } from "@lingui/react/macro"
import { Extension } from "@tiptap/core"
import { EditorContent, useEditor, type JSONContent } from "@tiptap/react"
import { Paperclip, Send, type LucideIcon } from "lucide-react"
import type { ChannelId } from "@audit/domain/ids"
import type { RichDoc } from "@audit/domain/tasks/schema"
import { Button } from "@audit/ui/components/ui/button.tsx"
import { chatExtensions, CHAT_INPUT_RULES } from "../docs/editor-extensions.ts"
import { useLinkNavigation } from "../editor/link-navigation.ts"
import { emptyDoc } from "../task-panel/rich-text.ts"
import { uploadFile } from "../../lib/upload.ts"
import { ErrorMessage } from "../feedback.tsx"
import { MentionPickerMenu, useMentionPicker } from "../mentions/mention-picker-menu.tsx"
import { MentionShortcuts } from "../mentions/mention-shortcuts.ts"

const TYPING_REFRESH_MS = 2000

/**
 * Enter sends, so Shift+Enter is the newline: a new line in a code block, a new item in a list,
 * and a line break anywhere else. Runs before the hard-break shortcut.
 */
const ChatNewline = Extension.create({
  name: "chatNewline",
  priority: 1000,
  addKeyboardShortcuts() {
    return {
      "Shift-Enter": ({ editor }) =>
        editor.commands.first(({ commands }) => [
          () => commands.newlineInCode(),
          () => commands.splitListItem("listItem"),
          () => commands.splitListItem("taskItem"),
        ]),
    }
  },
})

/** True when the document has no text and no embedded content. */
export const isBlankDoc = (doc: RichDoc): boolean => {
  const walk = (node: unknown): boolean => {
    if (typeof node !== "object" || node === null) return true
    const record = node as { type?: unknown; text?: unknown; content?: unknown }
    if (record.type === "image" || record.type === "fileAttachment") return false
    if (typeof record.text === "string" && record.text.trim() !== "") return false
    return !Array.isArray(record.content) || record.content.every(walk)
  }
  return walk(doc)
}

interface ComposerProps {
  readonly channelId: ChannelId
  readonly placeholder: string
  readonly submitLabel: string
  readonly submitIcon?: LucideIcon
  readonly onSubmit: (body: RichDoc) => Promise<void>
  readonly onTyping?: (typing: boolean) => void
  readonly onCancel?: () => void
  readonly initial?: RichDoc | undefined
}

/** Chat message composer. Enter sends, Shift+Enter inserts a newline, `@` opens the people picker. */
export function Composer({
  channelId,
  placeholder,
  submitLabel,
  submitIcon: SubmitIcon = Send,
  onSubmit,
  onTyping,
  onCancel,
  initial,
}: ComposerProps) {
  const { t } = useLingui()
  const [error, setError] = useState<unknown>(null)
  const [busy, setBusy] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)
  const picker = useMentionPicker()
  const links = useLinkNavigation()
  const [empty, setEmpty] = useState(() => isBlankDoc(initial ?? emptyDoc))
  useEffect(() => {
    mentionOpen.current = picker.trigger !== null
  })
  const typingAt = useRef(0)
  const mentionOpen = useRef(false)
  const submitRef = useRef<() => void>(() => undefined)

  const editor = useEditor({
    extensions: [...chatExtensions, picker.extension, MentionShortcuts, links, ChatNewline],
    enableInputRules: CHAT_INPUT_RULES,
    content: (initial ?? emptyDoc) as JSONContent,
    immediatelyRender: false,
    editorProps: {
      attributes: {
        role: "textbox",
        "aria-multiline": "true",
        "aria-label": placeholder,
        class:
          "rich-text rich-text-compact min-h-10 max-h-48 overflow-y-auto px-3 py-2 text-sm outline-none",
      },
      handleKeyDown: (_view, event) => {
        if (event.key !== "Enter" || event.shiftKey || mentionOpen.current) return false
        event.preventDefault()
        submitRef.current()
        return true
      },
    },
    onUpdate: ({ editor: instance }) => {
      setEmpty(isBlankDoc(instance.getJSON() as RichDoc))
      if (onTyping === undefined) return
      if (isBlankDoc(instance.getJSON() as RichDoc)) {
        typingAt.current = 0
        onTyping(false)
        return
      }
      const now = Date.now()
      if (now - typingAt.current < TYPING_REFRESH_MS) return
      typingAt.current = now
      onTyping(true)
    },
  })

  const submit = async () => {
    if (editor === null || busy) return
    const doc = editor.getJSON() as RichDoc
    if (isBlankDoc(doc)) return
    setBusy(true)
    setError(null)
    try {
      await onSubmit(doc)
      editor.commands.clearContent(true)
      typingAt.current = 0
      onTyping?.(false)
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }
  useEffect(() => {
    submitRef.current = () => void submit()
  })

  const attach = async (file: File) => {
    if (editor === null) return
    setError(null)
    try {
      const ref = await uploadFile(file, channelId)
      const node = ref.mime.startsWith("image/")
        ? { type: "image", attrs: { src: `/files/${ref.id}`, alt: ref.name } }
        : { type: "fileAttachment", attrs: { fileId: ref.id, name: ref.name, size: ref.size } }
      editor.chain().focus().insertContent(node).insertContent(" ").run()
    } catch (caught) {
      setError(caught)
    }
  }

  return (
    <div className="space-y-1">
      <MentionPickerMenu picker={picker} />
      <div className="rounded-md border bg-background focus-within:ring-2 focus-within:ring-ring">
        <div className="relative">
          <EditorContent editor={editor} />
          {empty ? (
            <span
              aria-hidden
              className="pointer-events-none absolute start-3 top-2 text-sm text-muted-foreground"
            >
              {placeholder}
            </span>
          ) : null}
        </div>
        <div className="flex items-center justify-between gap-2 border-t px-2 py-1">
          <div className="flex items-center gap-1">
            <input
              ref={fileInput}
              type="file"
              className="hidden"
              onChange={(event) => {
                const file = event.target.files?.[0]
                event.target.value = ""
                if (file !== undefined) void attach(file)
              }}
            />
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={t`Attach file`}
              onClick={() => fileInput.current?.click()}
            >
              <Paperclip className="size-4" />
            </Button>
          </div>
          <div className="flex items-center gap-2">
            {onCancel === undefined ? null : (
              <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
                {t`Cancel`}
              </Button>
            )}
            <Button type="button" size="sm" disabled={busy} onClick={() => void submit()}>
              <SubmitIcon className="size-4" />
              {submitLabel}
            </Button>
          </div>
        </div>
      </div>
      {error === null ? null : <ErrorMessage error={error} />}
    </div>
  )
}
