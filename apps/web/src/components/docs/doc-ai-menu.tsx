import { useState } from "react"
import { Trans, useLingui } from "@lingui/react/macro"
import type { TextSurface } from "./text-surface.ts"
import type { AiProposalId, DocId } from "@audit/domain/ids"
import { Button } from "@audit/ui/components/ui/button.tsx"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@audit/ui/components/ui/dialog.tsx"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@audit/ui/components/ui/dropdown-menu.tsx"
import { Sparkles } from "lucide-react"
import { ErrorMessage } from "../feedback.tsx"
import { AiTextDialog, useAiAction } from "../ai/ai-text-dialog.tsx"
import { openAssistantWith } from "../ai/ai-store.ts"
import { ProposalCard } from "../ai/assistant-parts.tsx"
import { MarkdownText } from "../rich-text/rich-text.tsx"

interface Result {
  readonly title: string
  readonly text: string
  /** Selection to replace when the result is inserted; null when insert is not offered. */
  readonly replace: { readonly from: number; readonly to: number } | null
}

/** Links proposed by "Link unlinked mentions", with the model's one-line summary. */
interface Proposed {
  readonly text: string
  readonly proposals: ReadonlyArray<AiProposalId>
}

/** Editor AI actions. Generated text is previewed and inserted only on request; writes go through proposals. */
export function DocAiMenu({
  docId,
  title,
  canWrite,
  surface,
}: {
  readonly docId: DocId
  readonly title: string
  readonly canWrite: boolean
  /** The editor showing the doc (live preview or source mode), read when an action runs. */
  readonly surface: () => TextSurface | null
}) {
  const { t } = useLingui()
  const action = useAiAction()
  const [result, setResult] = useState<Result | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [mentions, setMentions] = useState<Proposed | null>(null)

  const run = (
    kind: "summarize" | "rewrite" | "fix_grammar",
    label: string,
    needsSelection: boolean,
  ) => {
    const editor = surface()
    if (editor === null) return
    setNotice(null)
    if (!needsSelection) {
      action.mutate(
        { surface: "editor", action: kind, docId },
        { onSuccess: (data) => setResult({ title: label, text: data.text ?? "", replace: null }) },
      )
      return
    }
    const picked = editor.selection()
    if (picked.text === "") {
      setNotice(t`Select some text first.`)
      return
    }
    action.mutate(
      { surface: "editor", action: kind, docId, selection: picked.text },
      {
        onSuccess: (data) =>
          setResult({
            title: label,
            text: data.text ?? "",
            replace: canWrite ? { from: picked.from, to: picked.to } : null,
          }),
      },
    )
  }

  const insert = (text: string) => {
    const editor = surface()
    if (result === null || result.replace === null || editor === null) return
    editor.replace(result.replace, text)
  }

  const linkMentions = () => {
    setNotice(null)
    action.mutate(
      { surface: "editor", action: "link_mentions", docId },
      { onSuccess: (data) => setMentions({ text: data.text ?? "", proposals: data.proposals }) },
    )
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="sm" disabled={action.isPending}>
            <Sparkles aria-hidden="true" className="size-4" />
            <Trans>AI</Trans>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => run("summarize", t`Summary`, false)}>
            <Trans>Summarise document</Trans>
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => run("rewrite", t`Rewritten text`, true)}>
            <Trans>Rewrite selection</Trans>
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => run("fix_grammar", t`Corrected text`, true)}>
            <Trans>Fix grammar in selection</Trans>
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() =>
              openAssistantWith(
                t`Continue the document "${title}" (id ${docId}) from where it ends. Propose the addition as a document edit.`,
              )
            }
          >
            <Trans>Continue writing in assistant</Trans>
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() =>
              openAssistantWith(
                t`Extract the action items from the document "${title}" (id ${docId}) and propose each as a task.`,
              )
            }
          >
            <Trans>Extract tasks in assistant</Trans>
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={linkMentions}>
            <Trans>Link unlinked mentions</Trans>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {notice === null ? null : <output className="text-sm text-muted-foreground">{notice}</output>}
      {action.isError ? <ErrorMessage error={action.error} /> : null}
      {result === null ? null : (
        <AiTextDialog
          open
          onOpenChange={(open) => {
            if (!open) setResult(null)
          }}
          title={result.title}
          text={result.text}
          onInsert={result.replace === null ? undefined : insert}
        />
      )}
      {mentions === null ? null : (
        <LinkMentionsDialog
          result={mentions}
          onClose={() => {
            setMentions(null)
          }}
        />
      )}
    </>
  )
}

/** The proposed links, each approved or rejected on its own card. */
function LinkMentionsDialog({
  result,
  onClose,
}: {
  readonly result: Proposed
  readonly onClose: () => void
}) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <Trans>Link unlinked mentions</Trans>
          </DialogTitle>
        </DialogHeader>
        <div className="max-h-[60vh] space-y-3 overflow-y-auto">
          {result.text === "" ? null : <MarkdownText markdown={result.text} className="text-sm" />}
          {result.proposals.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              <Trans>No unlinked mentions to link.</Trans>
            </p>
          ) : (
            result.proposals.map((proposalId) => (
              <ProposalCard key={proposalId} proposalId={proposalId} />
            ))
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
