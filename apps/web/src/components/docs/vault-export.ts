import { useLingui } from "@lingui/react/macro"
import { toast } from "sonner"
import type { MarkdownMode } from "@audit/domain/docs/schema"
import type { EntityId } from "@audit/domain/ids"
import { errorKind } from "../../lib/errors.ts"
import { responseError } from "../../lib/upload.ts"

/**
 * Downloads a vault `.zip`: a doc's subtree or a project's docs (`rootId`), or without one the
 * whole workspace. POST keeps the export (and its trail row) out of cross-site navigations; the zip
 * is saved from an object URL under the name the server gives it.
 */
const downloadVault = async (rootId: EntityId | null, mode: MarkdownMode) => {
  const query = new URLSearchParams(rootId === null ? { mode } : { rootId, mode })
  const response = await fetch(`/api/vault/export?${query}`, {
    method: "POST",
    credentials: "same-origin",
  })
  if (!response.ok) throw await responseError(response)
  const disposition = response.headers.get("content-disposition") ?? ""
  const name = /filename="?([^";]+)"?/i.exec(disposition)?.[1]
  const url = URL.createObjectURL(await response.blob())
  const link = document.createElement("a")
  link.href = url
  link.download = name ?? "vault.zip"
  link.click()
  URL.revokeObjectURL(url)
}

/**
 * Exports as a vault with progress and failure toasts. `portable` writes plain Obsidian Markdown,
 * `lossless` keeps what an audit re-import needs.
 */
export const useVaultExport = () => {
  const { t } = useLingui()
  return (rootId: EntityId | null, mode: MarkdownMode) => {
    toast.promise(downloadVault(rootId, mode), {
      loading: t`Preparing the vault…`,
      success: t`Vault downloaded.`,
      error: (error: unknown) =>
        errorKind(error) === "forbidden"
          ? t`You don't have permission to do that.`
          : t`Could not export the vault.`,
    })
  }
}
