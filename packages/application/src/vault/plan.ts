/**
 * What a vault `.zip` imports as, decided from its directory alone, before any entry is read:
 * every entry name is checked (one unsafe path refuses the whole vault), the limits are applied to
 * the declared sizes, hidden and unsupported entries are left out, and the folders, notes and
 * attachments are laid out as the doc tree.
 */
import type { ImportIssue } from "@audit/domain/docs/schema"
import {
  VAULT_MAX_NOTE_BYTES,
  VAULT_MAX_NOTES,
  VAULT_MAX_UNCOMPRESSED_BYTES,
  type VaultImportFailure,
} from "@audit/domain/docs/vault"
import { baseName, entryPath, folderOf, isHiddenEntry, isNotePath, joinPath } from "./paths.ts"
import type { ZipEntry } from "./ports.ts"

/** A file of the vault and the zip entry holding it. */
export interface PlannedFile {
  /** Its path inside the vault, without the vault's own top folder. */
  readonly path: string
  readonly entry: ZipEntry
}

export interface VaultPlan {
  /** The vault's name: its single top folder, or the zip's name. */
  readonly name: string
  /** Every folder below the root holding a note (in it or below), parents first. */
  readonly folders: ReadonlyArray<string>
  readonly notes: ReadonlyArray<PlannedFile>
  readonly attachments: ReadonlyArray<PlannedFile>
  /** The folders and notes directly in each folder (`""` is the root), in zip order. */
  readonly children: ReadonlyMap<string, ReadonlyArray<string>>
  /**
   * The note holding a folder's own text: `Folder/Folder.md` inside it, else `Folder.md` beside
   * it (the root's is the note named like the vault). It is the folder's doc, not a child.
   */
  readonly folderNotes: ReadonlyMap<string, string>
  readonly issues: ReadonlyArray<ImportIssue>
}

export type PlanResult =
  | { readonly ok: true; readonly plan: VaultPlan }
  | { readonly ok: false; readonly failure: VaultImportFailure }

interface Kept {
  readonly segments: ReadonlyArray<string>
  readonly directory: boolean
  readonly entry: ZipEntry
}

/**
 * Lays out a vault from its zip entries. `fallbackName` names a vault without a single top
 * folder; attachments over `uploadLimitBytes` are left out like any upload over the limit.
 */
export const planVault = (
  entries: ReadonlyArray<ZipEntry>,
  options: { readonly fallbackName: string; readonly uploadLimitBytes: number },
): PlanResult => {
  const issues: ImportIssue[] = []
  const issue = (code: ImportIssue["code"], path: string) =>
    issues.push({ code, path, subject: path })
  let declared = 0
  const kept: Kept[] = []
  const skippedHidden = new Set<string>()
  const seen = new Set<string>()
  for (const entry of entries) {
    const checked = entryPath(entry.name)
    if (!checked.ok) return { ok: false, failure: checked.failure }
    declared += entry.size
    if (declared > VAULT_MAX_UNCOMPRESSED_BYTES) return { ok: false, failure: "too_large" }
    const { segments, directory } = checked
    if (isHiddenEntry(segments)) {
      // One issue per hidden folder or file, not one per file inside `.obsidian/`.
      const hidden = segments.findIndex((segment) => isHiddenEntry([segment]))
      const path = segments.slice(0, hidden + 1).join("/")
      if (!skippedHidden.has(path)) {
        skippedHidden.add(path)
        issue("skipped_entry", path)
      }
      continue
    }
    const path = segments.join("/")
    if (entry.symlink || entry.encrypted || (entry.method !== 0 && entry.method !== 8)) {
      issue("unsupported_entry", path)
      continue
    }
    const key = `${directory ? "d" : "f"}${path.toLowerCase()}`
    if (seen.has(key)) {
      if (!directory) issue("duplicate_path", path)
      continue
    }
    seen.add(key)
    kept.push({ segments, directory, entry })
  }

  // A vault zipped as its folder: that folder is the vault.
  const top = kept[0]?.segments[0]
  const single =
    top !== undefined &&
    kept.every((item) => item.segments[0] === top && (item.directory || item.segments.length > 1))
  const name = single ? top : options.fallbackName
  const strip = single ? 1 : 0

  const notes: PlannedFile[] = []
  const attachments: PlannedFile[] = []
  const folders: string[] = []
  const folderSet = new Set<string>()
  const children = new Map<string, string[]>([["", []]])
  const addFolder = (path: string): void => {
    if (path === "" || folderSet.has(path)) return
    addFolder(folderOf(path))
    folderSet.add(path)
    folders.push(path)
    children.set(path, [])
    children.get(folderOf(path))!.push(path)
  }
  for (const item of kept) {
    const segments = item.segments.slice(strip)
    if (segments.length === 0) continue
    const path = segments.join("/")
    // Folders become docs only when a note sits in them or below them: an attachments folder,
    // or an empty one, is no doc.
    if (item.directory) continue
    if (isNotePath(path)) {
      if (item.entry.size > VAULT_MAX_NOTE_BYTES) {
        issue("note_too_large", path)
        continue
      }
      if (notes.length >= VAULT_MAX_NOTES) return { ok: false, failure: "too_many_notes" }
      addFolder(folderOf(path))
      notes.push({ path, entry: item.entry })
      children.get(folderOf(path))!.push(path)
      continue
    }
    if (item.entry.size > options.uploadLimitBytes) {
      issue("attachment_too_large", path)
      continue
    }
    if (item.entry.size === 0) {
      issue("unsupported_entry", path)
      continue
    }
    attachments.push({ path, entry: item.entry })
  }

  const notePaths = new Map(notes.map((note) => [note.path.toLowerCase(), note.path]))
  const folderNotes = new Map<string, string>()
  const used = new Set<string>()
  for (const folder of ["", ...folders]) {
    const base = folder === "" ? name : baseName(folder)
    const inside = notePaths.get(joinPath(folder, `${base}.md`).toLowerCase())
    const beside =
      folder === ""
        ? undefined
        : notePaths.get(joinPath(folderOf(folder), `${base}.md`).toLowerCase())
    const note = inside ?? (beside !== undefined && !used.has(beside) ? beside : undefined)
    if (note === undefined) continue
    used.add(note)
    folderNotes.set(folder, note)
    const siblings = children.get(folderOf(note))!
    siblings.splice(siblings.indexOf(note), 1)
  }
  return { ok: true, plan: { name, folders, notes, attachments, children, folderNotes, issues } }
}
