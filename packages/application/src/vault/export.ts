/**
 * Vault export: a folder (a doc and the docs below it), a project or the whole workspace as an
 * Obsidian vault `.zip`, in portable or lossless mode. Only docs and files the requester can read
 * are included; a doc whose parent they cannot see sits at the top of the vault, so no hidden
 * title shows up as a folder name. Links between exported docs and to exported attachments point
 * inside the vault; the zip is streamed one entry at a time.
 */
import { CurrentActor } from "@audit/domain/actor"
import { type MarkdownMode, WORKSPACE_SPACE_ID } from "@audit/domain/docs/schema"
import { VAULT_MAX_EXPORT_BYTES } from "@audit/domain/docs/vault"
import { NotFound, ValidationError } from "@audit/domain/errors"
import type { DocId, EntityId, FileId } from "@audit/domain/ids"
import { type FrontMatterValue, writeFrontMatter } from "@audit/editor/frontmatter"
import { childrenOf, isJsonNode, type JsonNode, stringAttr } from "@audit/editor/json"
import { extractAnchors, extractLinks } from "@audit/editor/links"
import { jsonToMarkdown, type LinkTarget } from "@audit/editor/markdown"
import { EMPTY_DOC } from "@audit/editor/ydoc"
import { Effect, Schema, Stream } from "effect"
import { Authz } from "../authz.ts"
import * as Command from "../command.ts"
import { liveLinkText } from "../docs/content.ts"
import { currentUser } from "../current-user.ts"
import { AUDIT_ID_KEY, AUDIT_TITLE_KEY, exportFrontMatter } from "../docs/front-matter.ts"
import { type DocRow, DocsReads } from "../docs/ports.ts"
import { FileReads } from "../files/ports.ts"
import { ProjectReads } from "../projects/ports.ts"
import { ReferenceStore, resolveEntities } from "../references.ts"
import { BlobStore } from "../shared/blob-store.ts"
import { record } from "../trail.ts"
import { joinPath, uniqueName, vaultName } from "./paths.ts"
import { VaultArchive, type ZipFile } from "./ports.ts"

/** Folder of the vault holding its attachments. */
const ATTACHMENTS = "attachments"

const MEGABYTE = 1024 * 1024

/** What a vault export is of: the docs it holds and the name of its top folder. */
interface VaultScope {
  readonly name: string
  /** The doc whose own text is the vault folder's note, when exporting a folder. */
  readonly rootDoc: DocRow | null
  /** Every live doc in scope the requester can read. */
  readonly docs: ReadonlyArray<DocRow>
}

/** The live docs below `docId` the actor can read, `docId` itself excluded. */
const visibleSubtree = (docId: DocId) =>
  Effect.gen(function* () {
    const reads = yield* DocsReads
    const references = yield* ReferenceStore
    const ids = (yield* reads.listSubtreeIds(docId)).filter((id) => id !== docId)
    const visible = yield* references.filterVisible(yield* CurrentActor, ids as EntityId[])
    const rows: DocRow[] = []
    for (const id of visible) {
      const row = yield* reads.findDoc(id as DocId)
      if (row !== undefined) rows.push(row)
    }
    return rows
  })

/**
 * The docs a vault of `rootId` holds: a doc and its subtree, a project's docs, the space's docs,
 * or (without `rootId`) the space and every project the actor can see. A root they cannot read
 * is not found.
 */
const vaultScope = (rootId: EntityId | undefined) =>
  Effect.gen(function* () {
    const authz = yield* Authz
    const reads = yield* DocsReads
    const actor = yield* CurrentActor
    if (rootId === undefined) {
      const projects = yield* (yield* ProjectReads).listVisibleProjectIds(actor)
      const docs = [...(yield* reads.listSpaceDocs(actor))]
      for (const projectId of projects)
        docs.push(...(yield* reads.listProjectDocs(actor, projectId)))
      return { name: "Workspace", rootDoc: null, docs } satisfies VaultScope
    }
    if (rootId === WORKSPACE_SPACE_ID) {
      return {
        name: "Space",
        rootDoc: null,
        docs: yield* reads.listSpaceDocs(actor),
      } satisfies VaultScope
    }
    if (!(yield* authz.can("entity.read", rootId))) {
      return yield* new NotFound({ entity: "entity", id: rootId })
    }
    const doc = yield* reads.findDoc(rootId as DocId)
    if (doc !== undefined) {
      return {
        name: doc.title,
        rootDoc: doc,
        docs: yield* visibleSubtree(doc.id),
      } satisfies VaultScope
    }
    const ref = (yield* resolveEntities([rootId]))[rootId]
    if (ref?.type !== "project") return yield* new NotFound({ entity: "entity", id: rootId })
    return {
      name: ref.title ?? "Project",
      rootDoc: null,
      docs: yield* reads.listProjectDocs(actor, rootId as never),
    } satisfies VaultScope
  })

/** A doc's place in the vault. */
interface Placed {
  readonly row: DocRow
  /** Its note, from the vault's top folder. */
  readonly path: string
  /** Its folder, from the top folder (`""` is the top folder). */
  readonly folder: string
}

/** File ids a doc shows or links to: images, attachment blocks, links and embeds to files. */
const fileIdsOf = (json: JsonNode): string[] => {
  const ids: string[] = []
  const walk = (node: JsonNode): void => {
    if (node.type === "image") {
      const match = /^\/files\/([0-9a-fA-F-]{36})$/.exec(stringAttr(node, "src"))
      if (match !== null) ids.push(match[1]!)
    } else if (node.type === "fileAttachment") ids.push(stringAttr(node, "fileId"))
    else if (
      (node.type === "wikilink" || node.type === "embed") &&
      stringAttr(node, "targetType") === "file"
    ) {
      const id = stringAttr(node, "targetId")
      if (id !== "") ids.push(id)
    }
    for (const child of childrenOf(node)) walk(child)
  }
  walk(json)
  return ids
}

/** The relative path from a note in `folder` to `path`, each segment URL-encoded. */
const relativeTo = (folder: string, path: string): string => {
  const up = folder === "" ? 0 : folder.split("/").length
  return [...Array.from({ length: up }, () => ".."), ...path.split("/")]
    .map((segment) => (segment === ".." ? segment : encodeURIComponent(segment)))
    .join("/")
}

/** A vault ready to stream: its file name, how many docs and files, and the entries. */
export interface PreparedVaultExport {
  readonly filename: string
  readonly docs: number
  readonly files: number
  readonly entries: ReadonlyArray<ZipFile>
}

/**
 * Builds the vault of `rootId` (see `vaultScope`) in `mode`: each doc a note at a path that
 * mirrors the tree (a doc with children is a folder holding its own note, `Doc/Doc.md`), front
 * matter with its aliases and properties (lossless adds `audit.id`, and `audit.title` when the
 * file name differs from the title), readable attachments under `attachments/`, and links rewritten
 * to the vault's paths. Fails before anything is streamed when the vault would pass
 * `VAULT_MAX_EXPORT_BYTES`.
 */
export const prepareVaultExport = (rootId: EntityId | undefined, mode: MarkdownMode) =>
  Effect.gen(function* () {
    const reads = yield* DocsReads
    const references = yield* ReferenceStore
    const files = yield* FileReads
    const blobs = yield* BlobStore
    const actor = yield* CurrentActor
    const scope = yield* vaultScope(rootId)
    const top = vaultName(scope.name)

    // The tree: children under their nearest visible parent, in position order.
    const inScope = new Set<string>(scope.docs.map((doc) => doc.id))
    const childrenOfDoc = new Map<string, DocRow[]>()
    const topLevel: DocRow[] = []
    for (const doc of scope.docs) {
      if (inScope.has(doc.parentId)) {
        const list = childrenOfDoc.get(doc.parentId) ?? []
        list.push(doc)
        childrenOfDoc.set(doc.parentId, list)
      } else topLevel.push(doc)
    }
    const byPosition = (a: DocRow, b: DocRow) =>
      a.position < b.position ? -1 : a.position > b.position ? 1 : a.id < b.id ? -1 : 1
    const placed: Placed[] = []
    const topTaken = new Set<string>([ATTACHMENTS])
    if (scope.rootDoc !== null) {
      topTaken.add(`${top}.md`.toLowerCase())
      placed.push({ row: scope.rootDoc, path: `${top}.md`, folder: "" })
    }
    const lay = (docs: ReadonlyArray<DocRow>, folder: string, taken: Set<string>): void => {
      for (const doc of [...docs].sort(byPosition)) {
        const kids = childrenOfDoc.get(doc.id) ?? []
        const name = uniqueName(vaultName(doc.title), "", taken)
        taken.add(`${name}.md`.toLowerCase())
        if (kids.length === 0) {
          placed.push({ row: doc, path: joinPath(folder, `${name}.md`), folder })
          continue
        }
        const inner = joinPath(folder, name)
        placed.push({ row: doc, path: joinPath(inner, `${name}.md`), folder: inner })
        lay(kids, inner, new Set([`${name}.md`.toLowerCase()]))
      }
    }
    lay(topLevel, "", topTaken)

    // Content, and the files it uses that the requester may read.
    const contents = new Map<string, JsonNode>()
    for (const doc of placed) {
      const row = yield* reads.findDocContent(doc.row.id)
      contents.set(doc.row.id, isJsonNode(row?.content) ? row.content : EMPTY_DOC)
    }
    const wanted = [...new Set([...contents.values()].flatMap(fileIdsOf))]
    const readable =
      wanted.length === 0 ? [] : yield* references.filterVisible(actor, wanted as EntityId[])
    const attachments = new Map<
      string,
      { readonly name: string; readonly path: string; readonly blob: Blob }
    >()
    const attachmentNames = new Set<string>()
    for (const id of readable) {
      const file = yield* files.findDownload(id as FileId)
      const blob = file === undefined ? null : yield* blobs.get(file.storageKey).pipe(Effect.orDie)
      if (file === undefined || blob === null) continue
      const dot = file.name.lastIndexOf(".")
      const base = vaultName(dot > 0 ? file.name.slice(0, dot) : file.name)
      const extension = dot > 0 ? file.name.slice(dot).replaceAll(/[^.\p{L}\p{N}_-]/gu, "") : ""
      const name = uniqueName(base, extension, attachmentNames)
      attachments.set(id, { name, path: `${ATTACHMENTS}/${name}`, blob })
    }

    // Link paths: a note's name when no other note shares it, else its path, as Obsidian writes.
    const nameCount = new Map<string, number>()
    for (const doc of placed) {
      const key = doc.path.slice(doc.path.lastIndexOf("/") + 1).toLowerCase()
      nameCount.set(key, (nameCount.get(key) ?? 0) + 1)
    }
    const linkPath = new Map<string, string>()
    const headingText = new Map<string, ReadonlyMap<string, string>>()
    const linkedBlocks = new Map<string, Set<string>>()
    for (const doc of placed) {
      const file = doc.path.slice(doc.path.lastIndexOf("/") + 1)
      const unique = nameCount.get(file.toLowerCase()) === 1
      linkPath.set(doc.row.id, (unique ? file : doc.path).replace(/\.md$/, ""))
      const json = contents.get(doc.row.id)!
      headingText.set(
        doc.row.id,
        new Map(
          extractAnchors(json)
            .filter((a) => a.kind === "heading")
            .map((a) => [a.anchorId, a.text]),
        ),
      )
      for (const link of extractLinks(json)) {
        if (link.anchor?.startsWith("^") !== true) continue
        const target = link.targetId ?? doc.row.id
        const set = linkedBlocks.get(target) ?? new Set<string>()
        set.add(link.anchor.slice(1))
        linkedBlocks.set(target, set)
      }
    }

    const encoder = new TextEncoder()
    const entries: ZipFile[] = []
    let total = 0
    for (const doc of placed) {
      const own = contents.get(doc.row.id)!
      const rewrite = (node: JsonNode): JsonNode => {
        if (node.type === "image") {
          const match = /^\/files\/([0-9a-fA-F-]{36})$/.exec(stringAttr(node, "src"))
          const file = match === null ? undefined : attachments.get(match[1]!)
          return file === undefined
            ? node
            : { ...node, attrs: { ...node.attrs, src: relativeTo(doc.folder, file.path) } }
        }
        if (node.type === "fileAttachment") {
          const file = attachments.get(stringAttr(node, "fileId"))
          if (file === undefined) return node
          return {
            type: "embed",
            attrs: {
              targetType: "file",
              targetId: stringAttr(node, "fileId"),
              anchor: null,
              title: file.name,
            },
          }
        }
        if (node.type === "wikilink" || node.type === "embed") {
          const id = stringAttr(node, "targetId")
          const type = stringAttr(node, "targetType", "doc")
          if (type === "file") {
            const file = attachments.get(id)
            return file === undefined
              ? node
              : { ...node, attrs: { ...node.attrs, title: file.name } }
          }
          const path = type === "doc" && id !== doc.row.id ? linkPath.get(id) : undefined
          if (path === undefined) return node
          const title = placed.find((other) => other.row.id === id)!.row.title
          const alias = node.attrs?.alias
          return {
            ...node,
            attrs: {
              ...node.attrs,
              title: path,
              // Portable links show the doc's title where its file name differs.
              ...(mode === "portable" &&
              node.type === "wikilink" &&
              (alias === null || alias === undefined || alias === "") &&
              path !== title
                ? { alias: title }
                : {}),
            },
          }
        }
        const kids = childrenOf(node)
        if (kids.length === 0) return node
        const mapped = kids.map(rewrite)
        return mapped.every((child, at) => child === kids[at]) ? node : { ...node, content: mapped }
      }
      const json = rewrite(own)
      const live = mode === "portable" ? yield* liveLinkText(own) : undefined
      const body = jsonToMarkdown(json, {
        mode,
        docId: doc.row.id,
        blockIds: linkedBlocks.get(doc.row.id) ?? new Set(),
        ...(live === undefined
          ? {}
          : {
              resolveTitle: (target: LinkTarget) =>
                target.targetId !== null &&
                (linkPath.has(target.targetId) || attachments.has(target.targetId))
                  ? undefined
                  : live.resolveTitle(target),
              resolveAnchor: (target: LinkTarget & { readonly anchor: string }) =>
                (target.targetId === null
                  ? undefined
                  : headingText.get(target.targetId)?.get(target.anchor)) ??
                live.resolveAnchor(target),
            }),
      })
      const file = doc.path.slice(doc.path.lastIndexOf("/") + 1).replace(/\.md$/, "")
      const extra: Record<string, FrontMatterValue> =
        mode === "lossless"
          ? {
              [AUDIT_ID_KEY]: doc.row.id,
              ...(file === doc.row.title ? {} : { [AUDIT_TITLE_KEY]: doc.row.title }),
            }
          : {}
      const content = encoder.encode(
        writeFrontMatter(yield* exportFrontMatter(doc.row, mode, extra), body),
      )
      total += content.length
      entries.push({ path: `${top}/${doc.path}`, content, compress: true })
    }
    for (const file of attachments.values()) {
      total += file.blob.size
      entries.push({ path: `${top}/${file.path}`, content: file.blob, compress: false })
    }
    if (total > VAULT_MAX_EXPORT_BYTES) {
      return yield* new ValidationError({
        message: `The vault is larger than the ${Math.round(VAULT_MAX_EXPORT_BYTES / MEGABYTE)} MB export limit`,
        field: "rootId",
      })
    }
    return {
      filename: `${top}.zip`,
      docs: placed.length,
      files: attachments.size,
      entries,
    } satisfies PreparedVaultExport
  })

/** Records a vault export on the trail; the route then streams `vaultZip`. */
export const exportVault = Command.make("vault.export", {
  input: Schema.Struct({
    rootId: Schema.NullOr(Schema.String),
    mode: Schema.Literals(["portable", "lossless"]),
    docs: Schema.Int,
    files: Schema.Int,
  }),
  output: Schema.Void,
  // The root was checked when the vault was prepared; only people export.
  authorize: () => Effect.asVoid(currentUser("vault.export")),
  run: (input) =>
    record({
      action: "vault.exported",
      entityId: input.rootId as EntityId | null,
      details: { mode: input.mode, docs: input.docs, files: input.files },
    }),
})

/** The prepared vault as a zip byte stream. */
export const vaultZip = (vault: PreparedVaultExport) =>
  Effect.gen(function* () {
    const archive = yield* VaultArchive
    return archive.write(Stream.fromIterable(vault.entries))
  })
