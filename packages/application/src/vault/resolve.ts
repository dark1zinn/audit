/**
 * Links inside an imported vault, resolved the way Obsidian resolves them before anything else:
 * a path (from the vault root, relative to the note with `./` or `../`, or the end of a path), then
 * a note's name or title, then an alias. Several equally good matches are ambiguous: the note in
 * the linking note's folder wins, then the one with the shortest path; a tie stays unresolved.
 * Wikilinks, embeds, Markdown links and images all resolve here; what stays unresolved is listed.
 */
import type { ImportIssue } from "@audit/domain/docs/schema"
import type { DocId, FileId } from "@audit/domain/ids"
import { childrenOf, type JsonNode, stringAttr } from "@audit/editor/json"
import { baseName, folderOf } from "./paths.ts"

/** An imported note, with what links to it need. */
export interface VaultNote {
  readonly path: string
  readonly docId: DocId
  readonly title: string
  readonly aliases: ReadonlyArray<string>
  /** `audit.id` of a lossless export: links carrying it point here. */
  readonly oldId: string | null
  /** Heading ids by normalised heading text (`headingKey`). */
  readonly headings: ReadonlyMap<string, string>
  /** Every heading and block id of the note. */
  readonly ids: ReadonlySet<string>
}

/** An imported attachment, stored as a file. */
export interface VaultAttachment {
  readonly path: string
  readonly fileId: FileId
  readonly name: string
  readonly mime: string
  readonly size: number
}

type Found<T> =
  | { readonly kind: "found"; readonly value: T }
  | { readonly kind: "ambiguous" }
  | { readonly kind: "missing" }

const MISSING = { kind: "missing" } as const

const depth = (path: string) => path.split("/").length

/** Obsidian's tie-break: the only match, else the one in `folder`, else the shortest path. */
const choose = <T extends { readonly path: string }>(
  candidates: ReadonlyArray<T>,
  folder: string,
): Found<T> => {
  if (candidates.length === 0) return MISSING
  if (candidates.length === 1) return { kind: "found", value: candidates[0]! }
  const near = candidates.filter((candidate) => folderOf(candidate.path) === folder)
  if (near.length === 1) return { kind: "found", value: near[0]! }
  const shortest = Math.min(...candidates.map((candidate) => depth(candidate.path)))
  const best = candidates.filter((candidate) => depth(candidate.path) === shortest)
  return best.length === 1 ? { kind: "found", value: best[0]! } : { kind: "ambiguous" }
}

/** Normalises `a/./b/../c` from `folder`; `null` when it climbs out of the vault. */
const relativePath = (folder: string, target: string): string | null => {
  const out = folder === "" ? [] : folder.split("/")
  for (const segment of target.split("/")) {
    if (segment === "" || segment === ".") continue
    if (segment === "..") {
      if (out.length === 0) return null
      out.pop()
    } else out.push(segment)
  }
  return out.join("/")
}

/** Heading text as links name it: case, the characters Obsidian drops and spacing ignored. */
export const headingKey = (text: string): string =>
  text
    .toLowerCase()
    .replaceAll(/[#^:|[\]%]/g, " ")
    .replaceAll(/\s+/g, " ")
    .trim()

const push = <T>(map: Map<string, T[]>, key: string, value: T) => {
  const list = map.get(key)
  if (list === undefined) map.set(key, [value])
  else if (!list.includes(value)) list.push(value)
}

/** Lookups over the notes and attachments of one vault. */
export class VaultIndex {
  private readonly notesByPath = new Map<string, VaultNote>()
  private readonly notesByName = new Map<string, VaultNote[]>()
  private readonly notesByTitle = new Map<string, VaultNote[]>()
  private readonly notesByAlias = new Map<string, VaultNote[]>()
  private readonly notesByOldId = new Map<string, VaultNote>()
  private readonly filesByPath = new Map<string, VaultAttachment>()
  private readonly filesByName = new Map<string, VaultAttachment[]>()

  constructor(notes: ReadonlyArray<VaultNote>, attachments: ReadonlyArray<VaultAttachment>) {
    for (const note of notes) {
      const key = note.path.replace(/\.md$/i, "").toLowerCase()
      this.notesByPath.set(key, note)
      push(this.notesByName, baseName(key), note)
      push(this.notesByTitle, note.title.toLowerCase(), note)
      for (const alias of note.aliases) push(this.notesByAlias, alias.toLowerCase(), note)
      if (note.oldId !== null) this.notesByOldId.set(note.oldId.toLowerCase(), note)
    }
    for (const file of attachments) {
      const key = file.path.toLowerCase()
      this.filesByPath.set(key, file)
      push(this.filesByName, baseName(key), file)
    }
  }

  /** The note a lossless link's id named before export. */
  byOldId(id: string): VaultNote | undefined {
    return this.notesByOldId.get(id.toLowerCase())
  }

  /** The note `[[target]]` in a note of `folder` names. */
  note(target: string, folder: string): Found<VaultNote> {
    const link = target.trim().replace(/\.md$/i, "").toLowerCase()
    if (link.length === 0) return MISSING
    if (link.includes("/")) {
      const relative = /^\.\.?\//.test(link) ? relativePath(folder.toLowerCase(), link) : null
      const exact = this.notesByPath.get(relative ?? link.replace(/^\/+/, ""))
      if (exact !== undefined) return { kind: "found", value: exact }
      if (relative !== null) return MISSING
      const suffix = `/${link.replace(/^\/+/, "")}`
      return choose(
        [...this.notesByPath.entries()]
          .filter(([path]) => path.endsWith(suffix))
          .map(([, note]) => note),
        folder,
      )
    }
    for (const index of [this.notesByName, this.notesByTitle, this.notesByAlias]) {
      const found = choose(index.get(link) ?? [], folder)
      if (found.kind !== "missing") return found
    }
    return MISSING
  }

  /** The attachment a link or image in a note of `folder` names. */
  attachment(target: string, folder: string): Found<VaultAttachment> {
    const link = target.trim().toLowerCase()
    if (link.length === 0) return MISSING
    if (link.includes("/")) {
      const relative = relativePath(folder.toLowerCase(), link)
      const near = relative === null ? undefined : this.filesByPath.get(relative)
      if (near !== undefined) return { kind: "found", value: near }
      const exact = this.filesByPath.get(link.replace(/^(\.\.?\/)+|^\/+/, ""))
      if (exact !== undefined) return { kind: "found", value: exact }
    }
    return choose(this.filesByName.get(baseName(link)) ?? [], folder)
  }
}

/** The outcome of resolving one note's links inside the vault. */
export interface ResolvedNote {
  readonly json: JsonNode
  readonly issues: ReadonlyArray<ImportIssue>
  readonly resolved: number
  /** Titles of doc links still unresolved and not ambiguous: worth looking for outside the vault. */
  readonly outside: ReadonlySet<string>
  /** Attachments the note shows or links to, in order. */
  readonly attachments: ReadonlyArray<FileId>
}

const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/
const STORED_FILE = /^\/files\//

const decode = (path: string): string => {
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}

/** An anchor as stored: a heading's id, `^` and a block id, or the heading text when not found. */
const targetAnchor = (
  anchor: string | null,
  note: VaultNote,
): { anchor: string | null; ok: boolean } => {
  if (anchor === null) return { anchor, ok: true }
  if (anchor.startsWith("^")) return { anchor, ok: note.ids.has(anchor.slice(1)) }
  if (note.ids.has(anchor)) return { anchor, ok: true }
  // `[[Note#Top#Sub]]` names a nested heading: the last one is the target.
  const heading = note.headings.get(headingKey(anchor.slice(anchor.lastIndexOf("#") + 1)))
  return heading === undefined ? { anchor, ok: false } : { anchor: heading, ok: true }
}

/**
 * Resolves the links of the note at `path` (in `docId`'s content `json`) inside the vault:
 * wikilinks and embeds to notes and attachments, lossless ids of notes exported with the vault,
 * images and Markdown links with relative paths. An embedded image becomes an image, another
 * embedded file an attachment block.
 */
export const resolveInVault = (path: string, json: JsonNode, index: VaultIndex): ResolvedNote => {
  const folder = folderOf(path)
  const issues: ImportIssue[] = []
  const outside = new Set<string>()
  const attachments: FileId[] = []
  let resolved = 0
  const issue = (code: ImportIssue["code"], subject: string) => {
    if (!issues.some((known) => known.code === code && known.subject === subject)) {
      issues.push({ code, path, subject })
    }
  }
  const useFile = (file: VaultAttachment) => {
    if (!attachments.includes(file.fileId)) attachments.push(file.fileId)
    resolved += 1
  }
  const linkText = (title: string, anchor: string | null) =>
    anchor === null ? title : `${title}#${anchor}`

  const linkNode = (node: JsonNode): JsonNode => {
    const attrs = node.attrs ?? {}
    const targetType = stringAttr(node, "targetType", "doc")
    const targetId =
      typeof attrs.targetId === "string" && attrs.targetId.length > 0 ? attrs.targetId : null
    const title = stringAttr(node, "title")
    const anchor = typeof attrs.anchor === "string" && attrs.anchor.length > 0 ? attrs.anchor : null
    if (targetType === "file") {
      const found = index.attachment(title, folder)
      if (found.kind !== "found") {
        issue(found.kind === "ambiguous" ? "ambiguous_link" : "missing_attachment", title)
        return node
      }
      const file = found.value
      useFile(file)
      if (node.type === "wikilink") {
        return {
          ...node,
          attrs: { ...attrs, targetId: file.fileId, title: file.name, anchor: null },
        }
      }
      return file.mime.startsWith("image/")
        ? { type: "image", attrs: { src: `/files/${file.fileId}`, alt: null } }
        : {
            type: "fileAttachment",
            attrs: { fileId: file.fileId, name: file.name, size: file.size },
          }
    }
    if (targetType !== "doc") return node
    if (targetId === null && title.length === 0) return node // same-note: resolved on store
    let note: VaultNote | undefined
    if (targetId !== null) {
      note = index.byOldId(targetId)
      // Ids from elsewhere are checked against the importer's access when stored.
      if (note === undefined) return node
    } else {
      const found = index.note(title, folder)
      if (found.kind === "ambiguous") {
        issue("ambiguous_link", linkText(title, anchor))
        return node
      }
      if (found.kind === "missing") {
        outside.add(title)
        return node
      }
      note = found.value
    }
    const target = targetAnchor(anchor, note)
    if (!target.ok) issue("missing_anchor", linkText(title || note.title, anchor))
    resolved += 1
    return {
      ...node,
      attrs: { ...attrs, targetId: note.docId, title: note.title, anchor: target.anchor },
    }
  }

  const imageNode = (node: JsonNode): JsonNode => {
    const src = stringAttr(node, "src")
    if (STORED_FILE.test(src)) return node
    if (SCHEME.test(src) || src.startsWith("//")) {
      issue("missing_attachment", src)
      return node
    }
    const found = index.attachment(decode(src.split(/[?#]/)[0]!), folder)
    if (found.kind !== "found") {
      issue(found.kind === "ambiguous" ? "ambiguous_link" : "missing_attachment", src)
      return node
    }
    useFile(found.value)
    return { ...node, attrs: { ...node.attrs, src: `/files/${found.value.fileId}` } }
  }

  /** A text run carrying a link to a relative path: a wikilink to the note or file it names. */
  const markdownLink = (node: JsonNode): JsonNode => {
    const link = node.marks?.find((mark) => mark.type === "link")
    const href = typeof link?.attrs?.href === "string" ? link.attrs.href : ""
    if (link === undefined || href === "" || SCHEME.test(href) || /^[/#?]/.test(href)) return node
    const [rawPath, rawAnchor] = href.split("#", 2) as [string, string | undefined]
    const target = decode(rawPath!)
    const anchor = rawAnchor === undefined || rawAnchor === "" ? null : decode(rawAnchor)
    const text = node.text ?? ""
    const marks = node.marks!.filter((mark) => mark !== link)
    const { marks: _marks, ...bare } = node
    const unlinked: JsonNode = marks.length > 0 ? { ...bare, marks } : bare
    const isNote = /\.md$/i.test(target) || !/\.[A-Za-z0-9]{1,8}$/.test(target)
    if (isNote) {
      const found = index.note(target, folder)
      if (found.kind !== "found") {
        issue(found.kind === "ambiguous" ? "ambiguous_link" : "unresolved_link", href)
        return unlinked
      }
      const note = found.value
      const resolvedAnchor = targetAnchor(anchor, note)
      if (!resolvedAnchor.ok) issue("missing_anchor", href)
      resolved += 1
      return {
        type: "wikilink",
        attrs: {
          targetType: "doc",
          targetId: note.docId,
          anchor: resolvedAnchor.anchor,
          alias: text === note.title ? null : text,
          title: note.title,
        },
      }
    }
    const found = index.attachment(target, folder)
    if (found.kind !== "found") {
      issue(found.kind === "ambiguous" ? "ambiguous_link" : "missing_attachment", href)
      return unlinked
    }
    useFile(found.value)
    return {
      type: "wikilink",
      attrs: {
        targetType: "file",
        targetId: found.value.fileId,
        anchor: null,
        alias: text === found.value.name ? null : text,
        title: found.value.name,
      },
    }
  }

  const walk = (node: JsonNode): JsonNode => {
    if (node.type === "wikilink" || node.type === "embed") return linkNode(node)
    if (node.type === "image") return imageNode(node)
    if (node.type === "text") return markdownLink(node)
    const children = childrenOf(node)
    if (children.length === 0) return node
    const mapped = children.map(walk)
    return mapped.every((child, at) => child === children[at]) ? node : { ...node, content: mapped }
  }
  return { json: walk(json), issues, resolved, outside, attachments }
}
