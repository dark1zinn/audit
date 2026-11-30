/**
 * Obsidian vault import. Uploading a vault `.zip` (`startVaultImport`) stores it and queues a job;
 * the job (`runVaultImport`) imports it as its uploader: folders become docs, notes docs with their
 * front matter as aliases, tags and typed properties, attachments files (under the workspace's
 * upload limit and quota), and links resolve inside the vault first, then against the docs the
 * importer can see. Everything is written in one transaction with one trail row naming the new
 * root doc; progress, the report and a failure are kept on the import's row for its uploader.
 */
import { actorUserId, CurrentActor } from "@audit/domain/actor"
import {
  DOC_TITLE_MAX_LENGTH,
  type DocProperties,
  type DocAnchor,
  type ImportIssue,
} from "@audit/domain/docs/schema"
import {
  VAULT_MAX_ENTRIES,
  VAULT_MAX_REPORTED_ISSUES,
  VAULT_MAX_ZIP_BYTES,
  VaultImport,
  VaultImportFailure,
  VaultImportId,
  type VaultImportReport,
} from "@audit/domain/docs/vault"
import { ValidationError } from "@audit/domain/errors"
import { NotFound } from "@audit/domain/errors"
import { DocId, EntityId, type FileId } from "@audit/domain/ids"
import { initialKeys } from "@audit/domain/ordering"
import { newBlockId } from "@audit/editor/extensions"
import { type FrontMatterValue, parseFrontMatter } from "@audit/editor/frontmatter"
import { childrenOf, type JsonNode, stringAttr } from "@audit/editor/json"
import { extractLinks, mapLinks } from "@audit/editor/links"
import { markdownToJson } from "@audit/editor/markdown"
import { RICH_DOC_LIMITS } from "@audit/editor/sanitize"
import { jsonToText } from "@audit/editor/text"
import { EMPTY_DOC, jsonToState } from "@audit/editor/ydoc"
import { Cause, Effect, Schema } from "effect"
import { Authz } from "../authz.ts"
import * as Command from "../command.ts"
import { currentUser } from "../current-user.ts"
import { scopeUnder } from "../docs/commands.ts"
import { visiblePropertyLink } from "../docs/content.ts"
import { AUDIT_ID_KEY, AUDIT_TITLE_KEY, importFrontMatter } from "../docs/front-matter.ts"
import {
  closestTitled,
  headingAnchor,
  resolveSameNoteLinks,
  syncDocLinks,
  vetLinkTargets,
} from "../docs/links.ts"
import { DocsReads, DocsStore, type DocRow } from "../docs/ports.ts"
import { positionAmong } from "../docs/read.ts"
import { createEntity } from "../entities.ts"
import { deleteBlobs, FileContent, reserveStorage } from "../files/commands.ts"
import { cleanFileName } from "../files/media.ts"
import { FileStore, MediaProcessor } from "../files/ports.ts"
import { fileLimits } from "../files/queries.ts"
import { ReferenceStore } from "../references.ts"
import { cleanRichDoc } from "../rich-text.ts"
import { BlobStore } from "../shared/blob-store.ts"
import { newId } from "../shared/ids.ts"
import { defineJob, Jobs } from "../shared/jobs.ts"
import { emit, record } from "../trail.ts"
import { baseName, folderOf } from "./paths.ts"
import { planVault } from "./plan.ts"
import {
  type VaultArchiveError,
  VaultArchive,
  VaultImportStore,
  type VaultImportRow,
} from "./ports.ts"
import {
  headingKey,
  resolveInVault,
  type VaultAttachment,
  VaultIndex,
  type VaultNote,
} from "./resolve.ts"

/** Imports one uploaded vault, as the person who uploaded it. */
export const vaultImportJob = defineJob(
  "docs.vault-import",
  Schema.Struct({ importId: Schema.String }),
)

/** An import that stopped for a reason its uploader is shown. */
export class VaultImportFailed extends Schema.TaggedError<VaultImportFailed>()(
  "VaultImportFailed",
  { failure: VaultImportFailure },
) {}

const failed = (failure: VaultImportFailure) => new VaultImportFailed({ failure })

const toVaultImport = (row: VaultImportRow): VaultImport => ({
  id: row.id,
  parentId: row.parentId,
  name: row.name,
  status: row.status,
  phase: row.phase,
  done: row.done,
  total: row.total,
  rootDocId: row.rootDocId,
  report: row.report,
  failure: row.failure,
  createdAt: row.createdAt,
  finishedAt: row.finishedAt,
})

/** A doc title from a file or folder name: trimmed, cut to the title limit, or "Untitled". */
const docTitle = (raw: string): string => {
  const cut = raw.trim().slice(0, DOC_TITLE_MAX_LENGTH)
  const title = (/[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut).trim()
  return title.length > 0 ? title : "Untitled"
}

/**
 * Whether the actor may import a vault under `parentId` (a project, the space or a doc): they
 * create docs there, and it is writable. Needs no upload, so the route checks it first.
 */
export const authorizeVaultImport = (parentId: EntityId) =>
  Effect.gen(function* () {
    const authz = yield* Authz
    yield* authz.requireOn("doc.create", parentId)
    return yield* scopeUnder(parentId)
  })

/** The actor's own import; anyone else's is not found. */
const ownImport = (importId: VaultImportId) =>
  Effect.gen(function* () {
    const store = yield* VaultImportStore
    const userId = actorUserId(yield* CurrentActor)
    const row = yield* store.find(importId)
    if (row === undefined || row.createdBy !== userId) {
      return yield* new NotFound({ entity: "vault_import", id: importId })
    }
    return row
  })

/** A vault import the caller started, with its progress and report. */
export const getVaultImport = (importId: VaultImportId) =>
  ownImport(importId).pipe(Effect.map(toVaultImport))

export const StartVaultImportInput = Schema.Struct({
  parentId: EntityId,
  /** The uploaded file's name; without `.zip`, it names a vault without a single top folder. */
  name: Schema.String,
  content: FileContent,
})

/**
 * Stores an uploaded vault `.zip` (at most `VAULT_MAX_ZIP_BYTES`) and queues its import under
 * `parentId`. The import runs later, as the uploader, with every check made again.
 */
export const startVaultImport = Command.make("vault.import.start", {
  input: StartVaultImportInput,
  output: VaultImport,
  authorize: (input) => authorizeVaultImport(input.parentId),
  prepare: (input) =>
    Effect.gen(function* () {
      const size = input.content.size
      if (size === 0) {
        return yield* new ValidationError({ message: "The file is empty", field: "file" })
      }
      if (size > VAULT_MAX_ZIP_BYTES) {
        return yield* new ValidationError({
          message: "The vault is larger than the 1 GB import limit",
          field: "file",
        })
      }
      const id = yield* newId<VaultImportId>()
      const zipKey = `vault-imports/${id}.zip`
      yield* (yield* BlobStore).put(zipKey, input.content).pipe(Effect.orDie)
      return { id, zipKey, size }
    }),
  discard: (staged) => deleteBlobs([staged.zipKey]),
  run: (input, staged) =>
    Effect.gen(function* () {
      const store = yield* VaultImportStore
      const jobs = yield* Jobs
      const userId = yield* currentUser("vault.import.start")
      const scope = yield* scopeUnder(input.parentId)
      const name = docTitle(cleanFileName(input.name).replace(/\.zip$/i, ""))
      yield* store.insert({
        id: staged.id,
        createdBy: userId,
        parentId: input.parentId,
        name,
        zipKey: staged.zipKey,
      })
      yield* jobs.enqueue(vaultImportJob, { importId: staged.id })
      yield* record({
        action: "vault.import.start",
        entityId: input.parentId,
        projectId: scope.projectId,
        details: { importId: staged.id, name, bytes: staged.size },
      })
      const row = yield* store.find(staged.id)
      return toVaultImport(row!)
    }),
})

const archiveFailure = (error: VaultArchiveError): VaultImportFailed =>
  failed(
    error.reason === "too_many_entries"
      ? "too_many_entries"
      : error.reason === "unsupported" && error.entry === ""
        ? "too_large"
        : "not_a_zip",
  )

/** Gives every heading without an id a fresh one, so `[[Note#Heading]]` can point at it. */
const withHeadingIds = (json: JsonNode): JsonNode => {
  const taken = new Set<string>()
  const collect = (node: JsonNode): void => {
    const id = node.attrs?.id
    if (typeof id === "string") taken.add(id)
    for (const child of childrenOf(node)) collect(child)
  }
  collect(json)
  const fresh = () => {
    let id = newBlockId()
    while (taken.has(id)) id = newBlockId()
    taken.add(id)
    return id
  }
  const map = (node: JsonNode): JsonNode => {
    if (node.type === "heading" && typeof node.attrs?.id !== "string") {
      return { ...node, attrs: { ...node.attrs, id: fresh() } }
    }
    const children = childrenOf(node)
    if (children.length === 0) return node
    const mapped = children.map(map)
    return mapped.every((child, at) => child === children[at]) ? node : { ...node, content: mapped }
  }
  return map(json)
}

/** Heading ids by heading text, and every block id, of a note. */
const anchorsOf = (json: JsonNode) => {
  const headings = new Map<string, string>()
  const ids = new Set<string>()
  const walk = (node: JsonNode): void => {
    const id = node.attrs?.id
    if (typeof id === "string") {
      ids.add(id)
      if (node.type === "heading") {
        const key = headingKey(jsonToText({ type: "doc", content: [node] }))
        if (!headings.has(key)) headings.set(key, id)
      }
    }
    for (const child of childrenOf(node)) walk(child)
  }
  walk(json)
  return { headings, ids }
}

const listOf = (value: FrontMatterValue | undefined): ReadonlyArray<string> =>
  value === undefined || value === null
    ? []
    : Array.isArray(value)
      ? value.map((item) => String(item).trim())
      : [String(value).trim()]

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** A note read from the vault, before its links are resolved. */
interface ReadNote extends VaultNote {
  readonly json: JsonNode
  readonly data: Readonly<Record<string, FrontMatterValue>>
  /** The folder doc this note is the text of, when it is a folder note. */
  readonly folder: string | null
}

/** A doc the import creates, ready to store. */
interface PreparedDoc {
  readonly id: DocId
  /** The new doc it sits under; the import's target for the root. */
  readonly parentId: EntityId
  readonly title: string
  readonly json: JsonNode
  readonly properties: DocProperties
  readonly aliases: ReadonlyArray<string>
  readonly position: string
}

/** An attachment stored in the blob store, waiting for its row. */
interface StoredAttachment extends VaultAttachment {
  readonly sha256: string
  readonly storageKey: string
  readonly thumbnailKey: string | null
}

interface PreparedVault {
  readonly rootId: DocId
  readonly docs: ReadonlyArray<PreparedDoc>
  readonly attachments: ReadonlyArray<StoredAttachment & { readonly parentId: EntityId }>
  readonly report: VaultImportReport
}

/**
 * Reads, checks and resolves the vault outside the transaction: the zip's directory against the
 * limits, every note parsed, every attachment stored as a blob, every link resolved. Progress is
 * written as it goes. Stored blobs are removed again when this fails.
 */
const readVault = (importId: VaultImportId) =>
  Effect.gen(function* () {
    const store = yield* VaultImportStore
    const blobs = yield* BlobStore
    const archive = yield* VaultArchive
    const media = yield* MediaProcessor
    const reads = yield* DocsReads
    const actor = yield* CurrentActor
    const row = yield* ownImport(importId)
    const progress = (patch: Parameters<typeof store.update>[1]) => store.update(importId, patch)
    yield* progress({ status: "running", phase: "reading", done: 0, total: 0 })

    const zip = row.zipKey === null ? null : yield* blobs.get(row.zipKey).pipe(Effect.orDie)
    if (zip === null) return yield* failed("failed")
    const limits = yield* fileLimits
    const entries = yield* archive
      .list(zip, { maxEntries: VAULT_MAX_ENTRIES })
      .pipe(Effect.mapError(archiveFailure))
    const planned = planVault(entries, {
      fallbackName: row.name,
      uploadLimitBytes: limits.uploadLimitBytes,
    })
    if (!planned.ok) return yield* failed(planned.failure)
    const plan = planned.plan
    const attachmentBytes = plan.attachments.reduce((sum, file) => sum + file.entry.size, 0)
    if (limits.usedBytes + attachmentBytes > limits.quotaBytes) return yield* failed("quota")
    const scope = yield* scopeUnder(row.parentId)
    const issues: ImportIssue[] = [...plan.issues]

    // Ids first: links point at docs that do not exist yet.
    const rootId = yield* newId<DocId>()
    const folderIds = new Map<string, DocId>([["", rootId]])
    for (const folder of plan.folders) folderIds.set(folder, yield* newId<DocId>())
    const folderOfNote = new Map([...plan.folderNotes].map(([folder, note]) => [note, folder]))

    yield* progress({ total: plan.notes.length })
    const decoder = new TextDecoder()
    const notes: ReadNote[] = []
    for (const [at, file] of plan.notes.entries()) {
      const bytes = yield* archive.read(zip, file.entry).pipe(Effect.mapError(archiveFailure))
      const text = decoder
        .decode(bytes)
        .replace(/^\uFEFF/, "")
        .replaceAll("\r\n", "\n")
      const data = parseFrontMatter(text).data
      const folder = folderOfNote.get(file.path) ?? null
      const named =
        folder === null
          ? baseName(file.path).replace(/\.md$/i, "")
          : folder === ""
            ? plan.name
            : baseName(folder)
      const auditTitle = data[AUDIT_TITLE_KEY]
      const title = docTitle(typeof auditTitle === "string" ? auditTitle : named)
      let json: JsonNode = EMPTY_DOC
      if (text.length > RICH_DOC_LIMITS.doc.chars) {
        issues.push({ code: "note_too_large", path: file.path, subject: file.path })
      } else json = withHeadingIds(markdownToJson(text))
      const oldId = data[AUDIT_ID_KEY]
      notes.push({
        path: file.path,
        docId: folder === null ? yield* newId<DocId>() : folderIds.get(folder)!,
        title,
        aliases: [...listOf(data.aliases), ...listOf(data.alias)],
        oldId: typeof oldId === "string" && UUID.test(oldId) ? oldId : null,
        ...anchorsOf(json),
        json,
        data,
        folder,
      })
      if ((at + 1) % 25 === 0) yield* progress({ done: at + 1 })
    }

    yield* progress({ phase: "attachments", done: 0, total: plan.attachments.length })
    const stored: StoredAttachment[] = []
    const prepared = yield* Effect.gen(function* () {
      for (const [at, file] of plan.attachments.entries()) {
        const bytes = yield* archive.read(zip, file.entry).pipe(Effect.mapError(archiveFailure))
        const content = new Blob([bytes])
        const mime = yield* media.sniffMime(content)
        const sha256 = yield* media.sha256Hex(content)
        const thumbnail = yield* media.thumbnail(content, mime)
        const fileId = yield* newId<FileId>()
        const storageKey = `originals/${fileId}`
        const thumbnailKey = thumbnail === null ? null : `thumbnails/${fileId}.webp`
        yield* blobs.put(storageKey, content).pipe(Effect.orDie)
        if (thumbnail !== null && thumbnailKey !== null) {
          yield* blobs.put(thumbnailKey, thumbnail).pipe(Effect.orDie)
        }
        stored.push({
          path: file.path,
          fileId,
          name: cleanFileName(baseName(file.path)),
          mime,
          size: bytes.length,
          sha256,
          storageKey,
          thumbnailKey,
        })
        yield* progress({ done: at + 1 })
      }
      yield* progress({ phase: "notes", done: 0, total: notes.length })
      return yield* resolveVault(plan.name, plan.folders, plan.children, notes, stored, {
        rootId,
        folderIds,
        targetId: row.parentId,
        projectId: scope.projectId,
        issues,
        lookup: (titles) => reads.listVisibleDocsTitled(actor, titles),
      })
    }).pipe(
      Effect.onError(() =>
        deleteBlobs(stored.flatMap((file) => [file.storageKey, file.thumbnailKey])),
      ),
    )
    return prepared
  })

/** Where the notes of a vault go: the ids made for it and what links outside it resolve against. */
interface VaultTarget {
  readonly rootId: DocId
  readonly folderIds: ReadonlyMap<string, DocId>
  readonly targetId: EntityId
  readonly projectId: string | null
  readonly issues: ImportIssue[]
  readonly lookup: (titles: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<DocRow>>
}

/**
 * Resolves every note's links and front matter, lays the docs out as the tree (parents first,
 * children in zip order) and builds the report.
 */
const resolveVault = (
  name: string,
  folders: ReadonlyArray<string>,
  children: ReadonlyMap<string, ReadonlyArray<string>>,
  notes: ReadonlyArray<ReadNote>,
  attachments: ReadonlyArray<StoredAttachment>,
  target: VaultTarget,
) =>
  Effect.gen(function* () {
    const reads = yield* DocsReads
    const references = yield* ReferenceStore
    const actor = yield* CurrentActor
    const index = new VaultIndex(notes, attachments)
    const issues = target.issues
    let resolvedLinks = 0
    const parentOf = (note: ReadNote): DocId =>
      target.folderIds.get(note.folder === null ? folderOf(note.path) : folderOf(note.folder)) ??
      target.rootId
    const placementOf = (note: ReadNote) => ({
      parentId: note.folder === "" ? target.targetId : (parentOf(note) as EntityId),
      projectId: target.projectId,
    })

    // Inside the vault.
    const resolvedInVault = notes.map((note) => {
      const resolved = resolveInVault(note.path, note.json, index)
      issues.push(...resolved.issues)
      resolvedLinks += resolved.resolved
      return resolved
    })

    // Ids carried from elsewhere (lossless links to docs outside the vault) are kept only when the
    // importer can see them; others are unresolved links to their title, like any link to nothing.
    const own = new Set<string>([
      ...notes.map((note) => note.docId),
      ...attachments.map((file) => file.fileId),
    ])
    const carried = [
      ...new Set(
        resolvedInVault.flatMap((note) =>
          extractLinks(note.json).flatMap((link) =>
            link.targetId !== null && !own.has(link.targetId) ? [link.targetId] : [],
          ),
        ),
      ),
    ]
    const visible = new Set<string>(
      carried.length === 0 ? [] : yield* references.filterVisible(actor, carried as EntityId[]),
    )
    const inVault = resolvedInVault.map((note) => {
      const outsideTitles = new Set(note.outside)
      const json = mapLinks(note.json, (link) => {
        if (link.targetId === null || own.has(link.targetId)) return link
        if (visible.has(link.targetId)) {
          resolvedLinks += 1
          return link
        }
        if (link.targetType === "doc" && link.title.length > 0) outsideTitles.add(link.title)
        return { ...link, targetId: null }
      })
      return { ...note, json, outside: outsideTitles }
    })

    // Then against the docs the importer can see, for titles nothing in the vault answers to.
    const titles = [
      ...new Set(inVault.flatMap((note) => [...note.outside].map((t) => t.toLowerCase()))),
    ]
    const candidates = titles.length === 0 ? [] : yield* target.lookup(titles)
    const anchors = new Map<string, ReadonlyArray<DocAnchor>>()
    const outside: JsonNode[] = []
    for (const [at, note] of notes.entries()) {
      const placement = placementOf(note)
      const want = inVault[at]!.outside
      const chosen = new Map<string, DocRow>()
      for (const title of want) {
        const doc = closestTitled(candidates, title, placement)
        if (doc === undefined) continue
        chosen.set(title, doc)
        if (!anchors.has(doc.id)) anchors.set(doc.id, yield* reads.listAnchors(doc.id))
      }
      outside.push(
        chosen.size === 0
          ? inVault[at]!.json
          : mapLinks(inVault[at]!.json, (link) => {
              if (link.targetType !== "doc" || link.targetId !== null) return link
              const doc = chosen.get(link.title)
              if (doc === undefined) return link
              resolvedLinks += 1
              return {
                ...link,
                targetId: doc.id,
                title: doc.title,
                anchor: headingAnchor(link.anchor, anchors.get(doc.id) ?? []),
              }
            }),
      )
    }

    // What is left unresolved, and the stored form of each note.
    const contents = new Map<
      DocId,
      { json: JsonNode; properties: DocProperties; aliases: ReadonlyArray<string> }
    >()
    for (const [at, note] of notes.entries()) {
      const json = resolveSameNoteLinks(note.docId, outside[at]!)
      const walk = (node: JsonNode): void => {
        if (node.type === "wikilink" || node.type === "embed") {
          const targetId = stringAttr(node, "targetId")
          const title = stringAttr(node, "title")
          const anchor = stringAttr(node, "anchor")
          if (targetId === "" && title !== "") {
            const subject = anchor === "" ? title : `${title}#${anchor}`
            const known = issues.some(
              (issue) =>
                issue.path === note.path &&
                issue.subject === subject &&
                issue.code === "ambiguous_link",
            )
            if (!known) issues.push({ code: "unresolved_link", path: note.path, subject })
          } else if (
            targetId === note.docId &&
            anchor !== "" &&
            !note.ids.has(anchor.replace(/^\^/, ""))
          ) {
            issues.push({ code: "missing_anchor", path: note.path, subject: `#${anchor}` })
          }
          return
        }
        for (const child of childrenOf(node)) walk(child)
      }
      walk(json)
      const cleaned = yield* cleanRichDoc(json, "content", "doc").pipe(
        Effect.catch(() => {
          issues.push({ code: "note_too_large", path: note.path, subject: note.path })
          return Effect.succeed(EMPTY_DOC)
        }),
      )
      const front = yield* importFrontMatter(note.data, {
        title: note.title,
        path: note.path,
        resolveLink: (link) => {
          const inside =
            (link.id === null ? undefined : index.byOldId(link.id)) ??
            (() => {
              const found = index.note(link.title, folderOf(note.path))
              return found.kind === "found" ? found.value : undefined
            })()
          return inside === undefined
            ? visiblePropertyLink(placementOf(note))(link)
            : Effect.succeed(inside.docId as EntityId)
        },
      })
      issues.push(...front.issues)
      contents.set(note.docId, {
        json: cleaned,
        properties: front.properties,
        aliases: front.aliases,
      })
    }

    // The tree: the root, then each folder's folders and notes in zip order.
    const noteByPath = new Map(notes.map((note) => [note.path, note]))
    const docs: PreparedDoc[] = []
    const add = (id: DocId, parentId: EntityId, title: string, position: string) => {
      const content = contents.get(id)
      docs.push({
        id,
        parentId,
        title,
        position,
        json: content?.json ?? EMPTY_DOC,
        properties: content?.properties ?? {},
        aliases: content?.aliases ?? [],
      })
    }
    const titleOf = (id: DocId, fallback: string) =>
      notes.find((note) => note.docId === id)?.title ?? docTitle(fallback)
    add(target.rootId, target.targetId, titleOf(target.rootId, name), "")
    const layout = (folder: string, parentId: DocId): void => {
      const paths = children.get(folder) ?? []
      const keys = initialKeys(paths.length)
      for (const [at, path] of paths.entries()) {
        const folderId = target.folderIds.get(path)
        if (folderId !== undefined && folders.includes(path)) {
          add(folderId, parentId, titleOf(folderId, baseName(path)), keys[at]!)
          layout(path, folderId)
          continue
        }
        const note = noteByPath.get(path)
        if (note !== undefined) add(note.docId, parentId, note.title, keys[at]!)
      }
    }
    layout("", target.rootId)

    // Each attachment hangs off the first note showing it, else the root.
    const firstUse = new Map<FileId, DocId>()
    for (const [at, note] of notes.entries()) {
      for (const fileId of inVault[at]!.attachments) {
        if (!firstUse.has(fileId)) firstUse.set(fileId, note.docId)
      }
    }
    const unresolvedLinks = issues.filter(
      (issue) =>
        issue.code === "unresolved_link" ||
        issue.code === "ambiguous_link" ||
        issue.code === "missing_attachment",
    ).length
    const report: VaultImportReport = {
      notes: notes.length,
      folders: folders.length,
      attachments: attachments.length,
      resolvedLinks,
      unresolvedLinks,
      issues: issues.slice(0, VAULT_MAX_REPORTED_ISSUES),
      moreIssues: Math.max(0, issues.length - VAULT_MAX_REPORTED_ISSUES),
    }
    return {
      rootId: target.rootId,
      docs,
      attachments: attachments.map((file) => ({
        ...file,
        parentId: (firstUse.get(file.fileId) ?? target.rootId) as EntityId,
      })),
      report,
    } satisfies PreparedVault
  })

/**
 * Writes a resolved vault in the transaction: the docs and files, their links, one
 * `doc.vault_import` trail row on the root with the counts, and the finished import row.
 */
const writeVault = (importId: VaultImportId, vault: PreparedVault) =>
  Effect.gen(function* () {
    const docsStore = yield* DocsStore
    const files = yield* FileStore
    const imports = yield* VaultImportStore
    const userId = yield* currentUser("doc.vault_import")
    const row = yield* ownImport(importId)
    const scope = yield* scopeUnder(row.parentId)
    yield* reserveStorage(vault.attachments.reduce((sum, file) => sum + file.size, 0))
    const rootPosition = yield* positionAmong(row.parentId, undefined)
    const texts = new Map(vault.docs.map((doc) => [doc.id, jsonToText(doc.json)]))
    for (const doc of vault.docs) {
      yield* createEntity({
        id: doc.id,
        type: "doc",
        title: doc.title,
        searchText: texts.get(doc.id)!,
        parentId: doc.parentId,
        projectId: scope.projectId,
      })
    }
    for (const file of vault.attachments) {
      yield* createEntity({
        id: file.fileId,
        type: "file",
        title: file.name,
        searchText: file.name,
        parentId: file.parentId,
        projectId: scope.projectId,
      })
    }
    // Every target the vault names now exists; ids it carried from elsewhere must be visible.
    const now = new Date()
    const stored = new Map<DocId, JsonNode>()
    for (const doc of vault.docs) {
      const json = yield* vetLinkTargets(null, doc.json)
      stored.set(doc.id, json)
      const root = doc.id === vault.rootId
      yield* docsStore.insertDoc({
        id: doc.id,
        parentDocId: root ? scope.parentDocId : (doc.parentId as DocId),
        projectId: scope.projectId,
        position: root ? rootPosition : doc.position,
        ydoc: jsonToState(json),
        content: json as Record<string, unknown>,
        contentText: texts.get(doc.id)!,
        lastEditedBy: userId,
        lastEditedAt: now,
        ownerUserId: userId,
        properties: doc.properties,
        aliases: [...doc.aliases],
      })
    }
    for (const file of vault.attachments) {
      yield* files.insertFile({
        id: file.fileId,
        storageKey: file.storageKey,
        thumbnailKey: file.thumbnailKey,
        name: file.name,
        mime: file.mime,
        size: file.size,
        sha256: file.sha256,
        uploadedBy: userId,
        scanStatus: "skipped",
      })
    }
    for (const doc of vault.docs) yield* syncDocLinks(doc.id, stored.get(doc.id)!)
    const report = vault.report
    yield* record({
      action: "doc.vault_import",
      entityId: vault.rootId,
      entityType: "doc",
      projectId: scope.projectId,
      details: {
        importId,
        name: row.name,
        docs: vault.docs.length,
        notes: report.notes,
        folders: report.folders,
        attachments: report.attachments,
        resolvedLinks: report.resolvedLinks,
        unresolvedLinks: report.unresolvedLinks,
        issues: report.issues.length + report.moreIssues,
      },
    })
    for (const doc of vault.docs) {
      yield* emit({
        _tag: "DocChanged",
        kind: "created",
        docId: doc.id,
        entityId: doc.id,
        projectId: scope.projectId,
        actorId: userId,
        version: 1,
      })
    }
    yield* imports.update(importId, {
      status: "done",
      phase: "done",
      done: vault.docs.length,
      total: vault.docs.length,
      rootDocId: vault.rootId,
      report,
      failure: null,
      finishedAt: now,
    })
    return { rootDocId: vault.rootId }
  })

/** The import itself, as its uploader: read and resolve outside the transaction, then write. */
export const importVault = Command.make("doc.vault_import", {
  input: Schema.Struct({ importId: VaultImportId }),
  output: Schema.Struct({ rootDocId: DocId }),
  authorize: (input) =>
    Effect.gen(function* () {
      const row = yield* ownImport(input.importId)
      yield* authorizeVaultImport(row.parentId)
    }),
  prepare: (input) => readVault(input.importId),
  discard: (vault) =>
    deleteBlobs(vault.attachments.flatMap((file) => [file.storageKey, file.thumbnailKey])),
  run: (input, vault) => writeVault(input.importId, vault),
})

/** Why an import failed, for its uploader. Unexpected causes are logged and shown as `failed`. */
const failureOf = (cause: Cause.Cause<unknown>): VaultImportFailure => {
  const error = Cause.findErrorOption(cause)
  if (error._tag === "None") return "failed"
  const value = error.value as {
    readonly _tag?: string
    readonly failure?: VaultImportFailure
    readonly field?: string
  }
  switch (value._tag) {
    case "VaultImportFailed":
      return value.failure ?? "failed"
    case "Forbidden":
    case "NotFound":
      return "forbidden"
    case "ValidationError":
      // The storage quota is checked again in the transaction.
      return value.field === "file" ? "quota" : "failed"
    default:
      return "failed"
  }
}

/**
 * The job: imports the vault as its uploader while they are still an active member, records a
 * failure on the import's row, and removes the uploaded zip either way. Finished imports are
 * left alone, so a retried job does nothing twice.
 */
export const runVaultImport = (importId: VaultImportId) =>
  Effect.gen(function* () {
    const store = yield* VaultImportStore
    const authz = yield* Authz
    const row = yield* store.find(importId)
    if (row === undefined || row.status === "done" || row.status === "failed") return
    const role = yield* authz.workspaceRole(row.createdBy)
    const outcome =
      role === null
        ? Effect.fail(failed("forbidden"))
        : importVault
            .execute({ importId })
            .pipe(
              Effect.provideService(CurrentActor, { _tag: "user", userId: row.createdBy, role }),
            )
    yield* outcome.pipe(
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          const failure = failureOf(cause)
          if (failure === "failed") yield* Effect.logError("Vault import failed", cause)
          yield* store.update(importId, {
            status: "failed",
            phase: "done",
            failure,
            finishedAt: new Date(),
          })
        }),
      ),
    )
    if (row.zipKey !== null) {
      yield* deleteBlobs([row.zipKey])
      yield* store.update(importId, { zipKey: null })
    }
  })
