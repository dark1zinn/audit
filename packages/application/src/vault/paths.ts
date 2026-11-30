/**
 * Paths inside a vault: which zip entry names are safe to import, and the file names a vault
 * export gives docs, folders and attachments.
 */
import {
  VAULT_MAX_DEPTH,
  VAULT_MAX_NAME_BYTES,
  VAULT_MAX_PATH_BYTES,
} from "@audit/domain/docs/vault"

const encoder = new TextEncoder()
const byteLength = (text: string) => encoder.encode(text).length

export type EntryPath =
  | { readonly ok: true; readonly segments: ReadonlyArray<string>; readonly directory: boolean }
  | { readonly ok: false; readonly failure: "unsafe_path" | "too_deep" }

/**
 * The segments of a zip entry name, or why it may not be imported. `\` counts as a separator
 * (zips made on Windows use it), `.` segments are dropped; an absolute path, a drive letter, a
 * `..` segment, an empty segment, a control character, or a name or path over its byte limit is
 * unsafe; more than `VAULT_MAX_DEPTH` folders is too deep.
 */
export const entryPath = (name: string): EntryPath => {
  const path = name.replaceAll("\\", "/")
  // oxlint-disable-next-line no-control-regex -- control characters are what is refused
  if (/[\u0000-\u001f\u007f]/.test(path) || path.startsWith("/") || /^[A-Za-z]:/.test(path)) {
    return { ok: false, failure: "unsafe_path" }
  }
  if (byteLength(path) > VAULT_MAX_PATH_BYTES) return { ok: false, failure: "unsafe_path" }
  const directory = path.endsWith("/")
  const raw = (directory ? path.slice(0, -1) : path).split("/")
  const segments: string[] = []
  for (const segment of raw) {
    if (segment === ".") continue
    if (segment === ".." || segment.length === 0 || byteLength(segment) > VAULT_MAX_NAME_BYTES) {
      return { ok: false, failure: "unsafe_path" }
    }
    segments.push(segment)
  }
  if (segments.length === 0) return { ok: false, failure: "unsafe_path" }
  if (segments.length - (directory ? 0 : 1) > VAULT_MAX_DEPTH)
    return { ok: false, failure: "too_deep" }
  return { ok: true, segments, directory }
}

/** Hidden and system entries a vault carries besides its notes: `.obsidian/`, `__MACOSX/`… */
export const isHiddenEntry = (segments: ReadonlyArray<string>): boolean =>
  segments.some(
    (segment) => segment.startsWith(".") || segment === "__MACOSX" || segment === "Thumbs.db",
  )

/** A note: a Markdown file. Everything else in a vault is an attachment. */
export const isNotePath = (path: string): boolean => /\.md$/i.test(path)

/** The part of a path after its last `/`. */
export const baseName = (path: string): string => path.slice(path.lastIndexOf("/") + 1)

/** The folder of a path (`""` for the vault root). */
export const folderOf = (path: string): string => {
  const at = path.lastIndexOf("/")
  return at === -1 ? "" : path.slice(0, at)
}

/** Joins a folder and a name (the root folder is `""`). */
export const joinPath = (folder: string, name: string): string =>
  folder === "" ? name : `${folder}/${name}`

/** Cuts `text` to at most `max` UTF-8 bytes without splitting a character. */
const cutBytes = (text: string, max: number): string => {
  let out = ""
  let bytes = 0
  for (const char of text) {
    const size = byteLength(char)
    if (bytes + size > max) break
    out += char
    bytes += size
  }
  return out
}

/**
 * A file or folder name for a doc titled `title`: the characters Obsidian and the common file
 * systems refuse (`\ / : * ? " < > |`, and `# ^ [ ]`, which links reserve) become `-`, leading
 * dots and trailing dots and spaces go, and it is cut to leave room for a suffix and `.md`.
 */
export const vaultName = (title: string): string => {
  const cleaned = cutBytes(
    title
      // oxlint-disable-next-line no-control-regex -- control characters are replaced too
      .replaceAll(/[\u0000-\u001f\u007f\\/:*?"<>|#^[\]]/g, "-")
      .replace(/^[.\s]+/, "")
      .replace(/[.\s]+$/, ""),
    200,
  ).trim()
  return cleaned.length > 0 ? cleaned : "Untitled"
}

/**
 * `name` made unique among `taken` (compared ignoring case, as macOS and Windows do) by a
 * ` (2)`, ` (3)`… before `extension`; the result is added to `taken`.
 */
export const uniqueName = (name: string, extension: string, taken: Set<string>): string => {
  let candidate = `${name}${extension}`
  for (let n = 2; taken.has(candidate.toLowerCase()); n++) candidate = `${name} (${n})${extension}`
  taken.add(candidate.toLowerCase())
  return candidate
}
