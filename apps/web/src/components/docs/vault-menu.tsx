import { useLingui } from "@lingui/react/macro"
import { FolderArchive } from "lucide-react"
import type { EntityId } from "@audit/domain/ids"
import { Button } from "@audit/ui/components/ui/button.tsx"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@audit/ui/components/ui/dropdown-menu.tsx"
import { useVaultExport } from "./vault-export.ts"

interface VaultMenuProps {
  /** The project whose docs export; `null` in the space, which exports the whole workspace. */
  readonly projectId: EntityId | null
  readonly onImport: () => void
}

/** Docs tree menu: import an Obsidian vault here, or export these docs as one. */
export const VaultMenu = ({ projectId, onImport }: VaultMenuProps) => {
  const { t } = useLingui()
  const exportVault = useVaultExport()
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          size="icon-sm"
          variant="outline"
          aria-label={t`Vault import and export`}
        >
          <FolderArchive aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuItem onSelect={onImport}>{t`Import vault…`}</DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>
          {projectId === null ? t`Export the workspace as a vault` : t`Export project vault`}
        </DropdownMenuLabel>
        <DropdownMenuItem onSelect={() => exportVault(projectId, "portable")}>
          {t`Obsidian vault (.zip)`}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => exportVault(projectId, "lossless")}>
          {t`Lossless vault for re-import (.zip)`}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
