/**
 * Source mode: the doc's Markdown in CodeMirror 6, kept in step with the shared Yjs document by
 * `SourceSync`. Loaded on first use, so CodeMirror stays out of the app shell.
 */
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands"
import { markdown, markdownLanguage } from "@codemirror/lang-markdown"
import { defaultHighlightStyle, syntaxHighlighting } from "@codemirror/language"
import { Annotation, EditorState, type Extension, Transaction } from "@codemirror/state"
import { EditorView, keymap } from "@codemirror/view"
import type { HocuspocusProvider } from "@hocuspocus/provider"
import { useLingui } from "@lingui/react/macro"
import { useQueryClient } from "@tanstack/react-query"
import { useEffect, useRef, useState } from "react"
import type * as Y from "yjs"
import type { DocId } from "@audit/domain/ids"
import { SourceSync, type SourceSyncState } from "@audit/editor/source-sync"
import { ydocToJson } from "@audit/editor/ydoc"
import { sourceExtensions } from "./source-extensions.ts"

/** Marks the view changes that came from the document rather than from the person. */
const fromDoc = Annotation.define<true>()

export interface SourceEditorProps {
  readonly docId: DocId
  readonly docTitle: string
  readonly ydoc: Y.Doc
  readonly provider: HocuspocusProvider
  readonly writable: boolean
  readonly vimKeys: boolean
  readonly user: { readonly name: string; readonly color: string }
}

export default function SourceEditor(props: SourceEditorProps) {
  const { t } = useLingui()
  const { docId, ydoc, provider, writable, vimKeys, user } = props
  const queryClient = useQueryClient()
  const host = useRef<HTMLDivElement>(null)
  const [state, setState] = useState<SourceSyncState>("saved")
  const [synced, setSynced] = useState(provider.isSynced)
  // Read by the completion when it runs; a rename does not rebuild the editor.
  const title = useRef(props.docTitle)
  useEffect(() => {
    title.current = props.docTitle
  })

  useEffect(() => {
    const mark = () => setSynced(true)
    provider.on("synced", mark)
    return () => {
      provider.off("synced", mark)
    }
  }, [provider])

  useEffect(() => {
    provider.setAwarenessField("user", user)
  }, [provider, user])

  useEffect(() => {
    const parent = host.current
    if (parent === null || !synced) return
    let view: EditorView | null = null
    let sync: SourceSync | null = null
    let cancelled = false
    const start = async (vim: Extension) => {
      if (cancelled) return
      sync = new SourceSync({
        ydoc,
        view: {
          text: () => view?.state.doc.toString() ?? "",
          applyRemote: (changes) =>
            view?.dispatch({
              changes,
              annotations: [fromDoc.of(true), Transaction.addToHistory.of(false)],
            }),
        },
        onState: setState,
      })
      const live = sync
      view = new EditorView({
        parent,
        state: EditorState.create({
          doc: live.text,
          extensions: [
            vim,
            history(),
            keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
            markdown({ base: markdownLanguage }),
            syntaxHighlighting(defaultHighlightStyle),
            sourceExtensions({
              queryClient,
              docId,
              docTitle: () => title.current,
              currentDoc: () => ydocToJson(ydoc),
            }),
            EditorState.readOnly.of(!writable),
            EditorView.editable.of(writable),
            EditorView.contentAttributes.of({
              "aria-label": t`Document Markdown`,
              "aria-multiline": "true",
            }),
            EditorView.updateListener.of((update) => {
              for (const tr of update.transactions) {
                if (tr.docChanged && tr.annotation(fromDoc) !== true) live.local(tr.changes)
              }
            }),
          ],
        }),
      })
    }
    if (vimKeys) {
      void import("@replit/codemirror-vim").then(({ vim }) => start(vim()))
    } else {
      void start([])
    }
    return () => {
      cancelled = true
      // Writes what is left before the view goes away.
      sync?.destroy()
      view?.destroy()
    }
  }, [synced, ydoc, writable, vimKeys, queryClient, docId, t])

  return (
    <div className="space-y-1">
      <p aria-live="polite" className="text-muted-foreground text-xs" data-source-state={state}>
        {state === "saved"
          ? t`Markdown saved`
          : state === "pending"
            ? t`Saving…`
            : state === "waiting"
              ? t`Waiting for a co-editor to pause in this block…`
              : t`This Markdown cannot be saved yet. Fix it to save your changes.`}
      </p>
      <div
        ref={host}
        data-testid="source-editor"
        className="border-border mx-auto min-h-[60vh] max-w-[80ch] rounded-md border px-3"
      />
    </div>
  )
}
