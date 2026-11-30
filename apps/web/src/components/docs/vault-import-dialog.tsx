import { useEffect, useRef, useState } from "react"
import { useNavigate } from "@tanstack/react-router"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Trans, useLingui } from "@lingui/react/macro"
import {
  VAULT_MAX_DEPTH,
  VAULT_MAX_ENTRIES,
  VAULT_MAX_NOTES,
  VAULT_MAX_ZIP_BYTES,
  type VaultImport,
  type VaultImportFailure,
  type VaultImportPhase,
  type VaultImportReport,
} from "@audit/domain/docs/vault"
import type { DocId, EntityId } from "@audit/domain/ids"
import { Button } from "@audit/ui/components/ui/button.tsx"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@audit/ui/components/ui/dialog.tsx"
import { Progress } from "@audit/ui/components/ui/progress.tsx"
import { callApi } from "../../lib/api.ts"
import { errorKind } from "../../lib/errors.ts"
import { uploadVault } from "../../lib/upload.ts"
import { ErrorMessage } from "../feedback.tsx"
import { ImportIssueList } from "./import-issues.tsx"

interface VaultImportDialogProps {
  /** The folder (a project, the space or a doc) to import under; `null` keeps the dialog closed. */
  readonly parentId: EntityId | null
  readonly onOpenChange: (open: boolean) => void
  readonly hrefFor: (docId: DocId) => string
  /** Milliseconds between progress checks while the import runs. */
  readonly pollInterval?: number | undefined
}

const running = (job: VaultImport | undefined) =>
  job !== undefined && (job.status === "queued" || job.status === "running")

/**
 * Imports an Obsidian vault `.zip`: uploads it, follows the import's progress, then shows what was
 * imported and every issue, with a way to open the imported root doc.
 */
export const VaultImportDialog = ({
  parentId,
  onOpenChange,
  hrefFor,
  pollInterval = 1000,
}: VaultImportDialogProps) => {
  const { t } = useLingui()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const fileInput = useRef<HTMLInputElement>(null)
  const [file, setFile] = useState<File | null>(null)
  const [tooLarge, setTooLarge] = useState(false)
  const [started, setStarted] = useState<VaultImport | null>(null)

  const upload = useMutation({
    mutationFn: (args: { readonly file: File; readonly parentId: EntityId }) =>
      uploadVault(args.file, args.parentId),
    onSuccess: setStarted,
  })

  const progress = useQuery({
    queryKey: ["vault-import", started?.id],
    queryFn: () => {
      if (started === null) throw new Error("No import started")
      return callApi((api) => api.docs.vaultImport({ params: { importId: started.id } }))
    },
    enabled: started !== null && running(started),
    refetchInterval: (query) => (running(query.state.data) ? pollInterval : false),
  })
  const job = progress.data ?? started ?? undefined
  const status = job?.status
  const jobId = job?.id

  // The imported docs appear in the tree once the import is done.
  useEffect(() => {
    if (status === "done" && jobId !== undefined)
      void queryClient.invalidateQueries({ queryKey: ["docs"] })
  }, [status, jobId, queryClient])

  const close = () => {
    setFile(null)
    setTooLarge(false)
    setStarted(null)
    upload.reset()
    onOpenChange(false)
  }

  const start = () => {
    if (file === null || parentId === null) return
    if (file.size > VAULT_MAX_ZIP_BYTES) {
      setTooLarge(true)
      return
    }
    upload.mutate({ file, parentId })
  }

  const openRoot = (rootDocId: DocId) => {
    close()
    void navigate({ href: hrefFor(rootDocId) })
  }

  return (
    <Dialog
      open={parentId !== null}
      onOpenChange={(open) => {
        if (!open) close()
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            <Trans>Import vault</Trans>
          </DialogTitle>
          <DialogDescription>
            <Trans>
              Imports an Obsidian vault exported as a .zip: its notes become docs, its folders
              parent docs, and its links and attachments are kept.
            </Trans>
          </DialogDescription>
        </DialogHeader>
        {job === undefined ? (
          <div className="grid gap-3">
            <span id="vault-file-label" className="text-sm font-medium">
              {t`Vault .zip file`}
            </span>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                aria-labelledby="vault-file-label vault-file-name"
                disabled={upload.isPending}
                onClick={() => fileInput.current?.click()}
              >
                {t`Choose .zip file`}
              </Button>
              <span
                id="vault-file-name"
                className="min-w-0 truncate text-sm text-muted-foreground"
                title={file?.name}
              >
                {file?.name ?? t`No file chosen`}
              </span>
              <input
                ref={fileInput}
                type="file"
                accept=".zip,application/zip"
                tabIndex={-1}
                aria-hidden="true"
                className="sr-only"
                data-testid="vault-file"
                onChange={(event) => {
                  setFile(event.currentTarget.files?.[0] ?? null)
                  setTooLarge(false)
                  upload.reset()
                }}
              />
            </div>
            {tooLarge && (
              <p role="alert" className="text-sm text-destructive">
                {t`The .zip is larger than 1 GiB.`}
              </p>
            )}
            {upload.error !== null &&
              (errorKind(upload.error) === "validation" ? (
                <p role="alert" className="text-sm text-destructive">
                  {t`The file is not a vault .zip, or it is too large.`}
                </p>
              ) : (
                <ErrorMessage error={upload.error} />
              ))}
          </div>
        ) : (
          <VaultImportStatus job={job} />
        )}
        {progress.error !== null && <ErrorMessage error={progress.error} />}
        <DialogFooter>
          {job === undefined ? (
            <Button type="button" disabled={file === null || upload.isPending} onClick={start}>
              {upload.isPending ? t`Uploading…` : t`Import`}
            </Button>
          ) : job.status === "done" && job.rootDocId !== null ? (
            <Button type="button" onClick={() => job.rootDocId !== null && openRoot(job.rootDocId)}>
              <Trans>Open imported doc</Trans>
            </Button>
          ) : (
            <Button type="button" variant="outline" onClick={close}>
              {running(job) ? t`Continue in background` : t`Close`}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** Progress while the import runs, its report once done, or why it failed. */
const VaultImportStatus = ({ job }: { readonly job: VaultImport }) => {
  const { t } = useLingui()
  const phaseText: Record<VaultImportPhase, string> = {
    queued: t`Waiting to start`,
    reading: t`Reading the vault`,
    attachments: t`Storing attachments`,
    notes: t`Writing notes`,
    done: t`Finishing`,
  }
  const failureText: Record<VaultImportFailure, string> = {
    not_a_zip: t`The file is not a readable .zip archive.`,
    too_many_notes: t`The vault has more than ${VAULT_MAX_NOTES} notes.`,
    too_many_entries: t`The vault has more than ${VAULT_MAX_ENTRIES} files and folders.`,
    too_large: t`The vault is too large once unpacked.`,
    too_deep: t`The vault's folders are nested more than ${VAULT_MAX_DEPTH} levels deep.`,
    unsafe_path: t`The vault holds a path that leads outside it.`,
    quota: t`The workspace's storage is full.`,
    forbidden: t`You can no longer add docs there.`,
    failed: t`The import stopped on an unexpected error. Try again.`,
  }
  const { name } = job

  if (job.status === "failed") {
    return (
      <div role="alert" className="space-y-1 text-sm">
        <p className="font-medium text-destructive">{t`Import of “${name}” failed.`}</p>
        <p>{failureText[job.failure ?? "failed"]}</p>
        <p className="text-muted-foreground">{t`Nothing was imported.`}</p>
      </div>
    )
  }

  if (job.status === "done" && job.report !== null) {
    return <VaultImportReportView name={name} report={job.report} />
  }

  const { done, total } = job
  const phase = phaseText[job.phase]
  const percent = total > 0 ? Math.round((done / total) * 100) : 0
  return (
    <div className="space-y-2" aria-busy="true">
      <p className="text-sm font-medium">{t`Importing “${name}”…`}</p>
      <Progress value={percent} aria-label={t`Import progress`} />
      <output aria-live="polite" className="block text-sm text-muted-foreground">
        {total > 0 ? t`${phase}: ${done} of ${total}` : phase}
      </output>
    </div>
  )
}

const VaultImportReportView = ({
  name,
  report,
}: {
  readonly name: string
  readonly report: VaultImportReport
}) => {
  const { t } = useLingui()
  const counts: ReadonlyArray<readonly [string, number]> = [
    [t`Notes`, report.notes],
    [t`Folders`, report.folders],
    [t`Attachments`, report.attachments],
    [t`Resolved links`, report.resolvedLinks],
    [t`Unresolved links`, report.unresolvedLinks],
  ]
  return (
    <div className="space-y-3">
      <output className="block text-sm font-medium">{t`Imported “${name}”.`}</output>
      <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-sm">
        {counts.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="text-end tabular-nums" aria-label={`${label}: ${value}`}>
              {value}
            </dd>
          </div>
        ))}
      </dl>
      {report.issues.length > 0 || report.moreIssues > 0 ? (
        <ImportIssueList issues={report.issues} more={report.moreIssues} />
      ) : (
        <p className="text-sm text-muted-foreground">{t`No issues.`}</p>
      )}
    </div>
  )
}
