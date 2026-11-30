import { Schema } from "effect"
import { ResourceRole } from "../roles.ts"
import { PrincipalInput, RevokeAccessInput } from "../projects/schema.ts"
import { CommentId, DocId, DocVersionId, EntityId, ProjectId, UserId } from "../ids.ts"
import { RichDoc } from "../tasks/schema.ts"
import { ReferenceKind } from "../entity.ts"

/** The workspace-wide doc space: one `space` entity, created by migration. Parent of space docs. */
export const WORKSPACE_SPACE_ID = "018f0000-0000-7000-8000-000000000001" as EntityId

/** Longest doc title, in UTF-16 code units. */
export const DOC_TITLE_MAX_LENGTH = 300

export const DocTitle = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isMinLength(1),
  Schema.isMaxLength(DOC_TITLE_MAX_LENGTH),
)
export type DocTitle = typeof DocTitle.Type

/** An emoji or icon name; `null` clears it. */
export const DocIcon = Schema.NullOr(Schema.String.check(Schema.isMaxLength(64)))

/** Most properties one doc may carry. */
export const MAX_DOC_PROPERTIES = 50

/**
 * One typed property value: text, number, date (`YYYY-MM-DD`), checkbox, list of text, or a link to
 * an entity (doc, task, person…), as in Obsidian's property types.
 */
export const DocPropertyValue = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("text"),
    value: Schema.String.check(Schema.isMaxLength(2000)),
  }),
  Schema.Struct({ type: Schema.Literal("number"), value: Schema.Finite }),
  Schema.Struct({
    type: Schema.Literal("date"),
    value: Schema.String.check(Schema.isPattern(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/)),
  }),
  Schema.Struct({ type: Schema.Literal("checkbox"), value: Schema.Boolean }),
  Schema.Struct({
    type: Schema.Literal("list"),
    value: Schema.Array(Schema.String.check(Schema.isMaxLength(200))).check(Schema.isMaxLength(50)),
  }),
  Schema.Struct({ type: Schema.Literal("link"), value: EntityId }),
])
export type DocPropertyValue = typeof DocPropertyValue.Type
export type DocPropertyType = DocPropertyValue["type"]

/** A property name: letters, digits, spaces, `_` and `-`, starting with a letter or digit. */
const PROPERTY_KEY = /^[\p{L}\p{N}][\p{L}\p{N} _-]{0,63}$/u

export const DocPropertyKey = Schema.String.check(Schema.isPattern(PROPERTY_KEY))

export const DocProperties = Schema.Record(Schema.String, DocPropertyValue).check(
  Schema.makeFilter<Readonly<Record<string, unknown>>>(
    // A refined key schema would silently drop bad names; checking them here rejects them.
    (record) => {
      const keys = Object.keys(record)
      return keys.length <= MAX_DOC_PROPERTIES && keys.every((key) => PROPERTY_KEY.test(key))
    },
  ),
)
export type DocProperties = typeof DocProperties.Type

export const SetDocPropertiesInput = Schema.Struct({
  properties: DocProperties,
  version: Schema.optionalKey(Schema.Int),
})
export type SetDocPropertiesInput = typeof SetDocPropertiesInput.Type

/** One doc in a tree listing; the client nests them by `parentId`. */
export const DocNode = Schema.Struct({
  id: DocId,
  /** A project id, the space id, or the parent doc id. */
  parentId: EntityId,
  projectId: Schema.NullOr(ProjectId),
  title: Schema.String,
  icon: Schema.NullOr(Schema.String),
  position: Schema.String,
  restricted: Schema.Boolean,
  reviewEveryDays: Schema.NullOr(Schema.Int),
  ownerUserId: Schema.NullOr(UserId),
  verifiedAt: Schema.NullOr(Schema.Date),
  lastEditedAt: Schema.NullOr(Schema.Date),
  updatedAt: Schema.Date,
  createdBy: Schema.NullOr(UserId),
  version: Schema.Int,
  /** The day (`YYYY-MM-DD`) of a daily note, personal or project; null for other docs. */
  dailyDate: Schema.NullOr(Schema.String),
  /** A person's private doc (their daily notes): admins cannot reach it without the recorded read. */
  personal: Schema.Boolean,
  /** Typed properties, Obsidian style; mapped to YAML front matter on export. */
  properties: DocProperties,
  /** Other names the doc answers to in links and the quick switcher (Obsidian `aliases`). */
  aliases: Schema.Array(Schema.String),
})
export type DocNode = typeof DocNode.Type

/** A calendar day, `YYYY-MM-DD`. */
export const DayDate = Schema.String.check(
  Schema.isPattern(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/),
)

/**
 * Opens the daily note of `date`, creating it from the daily template when it does not exist yet:
 * the caller's private note, or the shared note of `projectId` when that project has them on.
 */
export const OpenDailyNoteInput = Schema.Struct({
  date: DayDate,
  projectId: Schema.optionalKey(ProjectId),
})
export type OpenDailyNoteInput = typeof OpenDailyNoteInput.Type

/** Whether a project keeps a shared daily note. */
export const DailyNoteSetting = Schema.Struct({ enabled: Schema.Boolean })
export type DailyNoteSetting = typeof DailyNoteSetting.Type

/**
 * A private doc as read through the recorded admin path: its node, its content for a read-only
 * view, and its Markdown.
 */
export const AdminDocRead = Schema.Struct({
  ...DocNode.fields,
  content: Schema.NullOr(RichDoc),
  markdown: Schema.String,
})
export type AdminDocRead = typeof AdminDocRead.Type

/** One of a person's private docs (daily notes) as listed for the recorded admin read. */
export const AdminPersonalDocListing = Schema.Struct({
  id: DocId,
  title: Schema.String,
  dailyDate: Schema.NullOr(Schema.String),
  updatedAt: Schema.Date,
})
export type AdminPersonalDocListing = typeof AdminPersonalDocListing.Type

export const DocDetail = Schema.Struct({
  ...DocNode.fields,
  /** The caller's effective role on this doc. */
  myRole: ResourceRole,
})
export type DocDetail = typeof DocDetail.Type

export const CreateDocInput = Schema.Struct({
  parentId: EntityId,
  title: DocTitle,
  icon: Schema.optionalKey(DocIcon),
  /** Place after this sibling; `null` puts it first; omitted puts it last. */
  afterId: Schema.optionalKey(Schema.NullOr(DocId)),
})
export type CreateDocInput = typeof CreateDocInput.Type

/** Most aliases one doc may have. */
export const MAX_DOC_ALIASES = 20

/**
 * Replaces a doc's aliases: each a valid doc title, no two equal ignoring case, none equal to the
 * doc's title.
 */
export const SetDocAliasesInput = Schema.Struct({
  aliases: Schema.Array(DocTitle).check(Schema.isMaxLength(MAX_DOC_ALIASES)),
  version: Schema.optionalKey(Schema.Int),
})
export type SetDocAliasesInput = typeof SetDocAliasesInput.Type

export const RenameDocInput = Schema.Struct({
  title: DocTitle,
  version: Schema.optionalKey(Schema.Int),
})
export type RenameDocInput = typeof RenameDocInput.Type

export const SetDocIconInput = Schema.Struct({
  icon: DocIcon,
  version: Schema.optionalKey(Schema.Int),
})
export type SetDocIconInput = typeof SetDocIconInput.Type

export const MoveDocInput = Schema.Struct({
  parentId: EntityId,
  /** Place after this sibling; `null` puts it first; omitted puts it last. */
  afterId: Schema.optionalKey(Schema.NullOr(DocId)),
  version: Schema.optionalKey(Schema.Int),
})
export type MoveDocInput = typeof MoveDocInput.Type

export const DeleteDocInput = Schema.Struct({ version: Schema.optionalKey(Schema.Int) })
export type DeleteDocInput = typeof DeleteDocInput.Type

export const SetDocRestrictedInput = Schema.Struct({
  restricted: Schema.Boolean,
  version: Schema.optionalKey(Schema.Int),
})
export type SetDocRestrictedInput = typeof SetDocRestrictedInput.Type

/** Freshness: how often the owner must verify the doc. `null` turns review off. */
export const SetDocReviewInput = Schema.Struct({
  reviewEveryDays: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3650 }))),
  ownerUserId: Schema.NullOr(UserId),
})
export type SetDocReviewInput = typeof SetDocReviewInput.Type

export const DocAccessInput = PrincipalInput
export type DocAccessInput = typeof DocAccessInput.Type

export const DocRevokeInput = RevokeAccessInput
export type DocRevokeInput = typeof DocRevokeInput.Type

export const VersionKind = Schema.Literals(["auto", "named", "restore"])
export type VersionKind = typeof VersionKind.Type

export const DocVersion = Schema.Struct({
  id: DocVersionId,
  docId: DocId,
  version: Schema.Int,
  label: Schema.NullOr(Schema.String),
  kind: VersionKind,
  createdBy: Schema.NullOr(UserId),
  createdAt: Schema.Date,
})
export type DocVersion = typeof DocVersion.Type

/** A version with its Tiptap JSON, for side-by-side diffs. */
export const DocVersionContent = Schema.Struct({
  ...DocVersion.fields,
  content: Schema.NullOr(RichDoc),
})
export type DocVersionContent = typeof DocVersionContent.Type

export const CreateVersionInput = Schema.Struct({
  label: Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(120)),
})
export type CreateVersionInput = typeof CreateVersionInput.Type

/** Anchored doc comment; text range is Yjs relative positions (base64) plus the quoted text. */
export const DocComment = Schema.Struct({
  id: CommentId,
  docId: DocId,
  authorId: UserId,
  body: RichDoc,
  bodyText: Schema.String,
  anchor: Schema.NullOr(RichDoc),
  parentCommentId: Schema.NullOr(CommentId),
  resolvedAt: Schema.NullOr(Schema.Date),
  editedAt: Schema.NullOr(Schema.Date),
  createdAt: Schema.Date,
  version: Schema.Int,
})
export type DocComment = typeof DocComment.Type

export const CreateDocCommentInput = Schema.Struct({
  body: RichDoc,
  anchor: Schema.optionalKey(Schema.NullOr(RichDoc)),
  parentCommentId: Schema.optionalKey(Schema.NullOr(CommentId)),
})
export type CreateDocCommentInput = typeof CreateDocCommentInput.Type

export const UpdateDocCommentInput = Schema.Struct({
  body: Schema.optionalKey(RichDoc),
  resolved: Schema.optionalKey(Schema.Boolean),
  version: Schema.optionalKey(Schema.Int),
})
export type UpdateDocCommentInput = typeof UpdateDocCommentInput.Type

export const ImportMarkdownInput = Schema.Struct({
  parentId: EntityId,
  title: Schema.optionalKey(DocTitle),
  markdown: Schema.String.check(Schema.isMaxLength(2_000_000)),
})
export type ImportMarkdownInput = typeof ImportMarkdownInput.Type

/**
 * Why part of an imported file was not imported as written. Front matter: a property with an
 * invalid name or value, an empty value, more than 50 properties, an alias that is no valid title
 * (or a duplicate, or the title itself), more than 20 aliases, a tag that is no tag path, a link
 * property naming nothing the importer can see (kept as text). Vaults add the codes of
 * `VaultIssueCode`.
 */
export const FrontMatterIssueCode = Schema.Literals([
  "invalid_property",
  "empty_property",
  "too_many_properties",
  "invalid_alias",
  "too_many_aliases",
  "invalid_tag",
  "unresolved_property_link",
])
export type FrontMatterIssueCode = typeof FrontMatterIssueCode.Type

/**
 * Vault entries and links: a path outside the vault or otherwise unsafe, a hidden or system entry
 * (`.obsidian/`, `__MACOSX/`) skipped, a symlink or encrypted or unsupported entry, a path given
 * twice, a note or attachment over its size limit, a link no doc, heading, block or file answers
 * to, a title that several notes share equally, and an attachment nothing could be stored for.
 */
export const VaultIssueCode = Schema.Literals([
  "unsafe_path",
  "skipped_entry",
  "unsupported_entry",
  "duplicate_path",
  "note_too_large",
  "attachment_too_large",
  "unresolved_link",
  "ambiguous_link",
  "missing_anchor",
  "missing_attachment",
])
export type VaultIssueCode = typeof VaultIssueCode.Type

export const ImportIssueCode = Schema.Union([FrontMatterIssueCode, VaultIssueCode])
export type ImportIssueCode = typeof ImportIssueCode.Type

/** One thing an import kept back or could not resolve, for the import report. */
export const ImportIssue = Schema.Struct({
  code: ImportIssueCode,
  /** The file inside the vault it concerns; empty for a single Markdown import. */
  path: Schema.String,
  /** What it concerns: a property name, an alias, a tag, a link's text or an entry's path. */
  subject: Schema.String,
})
export type ImportIssue = typeof ImportIssue.Type

/** An imported doc and what its front matter could not carry over. */
export const ImportedDoc = Schema.Struct({
  ...DocNode.fields,
  issues: Schema.Array(ImportIssue),
})
export type ImportedDoc = typeof ImportedDoc.Type

export const ExportFormat = Schema.Literals(["md", "html"])
export type ExportFormat = typeof ExportFormat.Type

/** Quick switcher lookup: the docs whose title, an alias or a heading matches `q`. */
export const DocSwitchQuery = Schema.Struct({
  q: Schema.String.check(Schema.isMaxLength(200)),
})
export type DocSwitchQuery = typeof DocSwitchQuery.Type

export const DocSwitchMatch = Schema.Literals(["title", "alias", "heading"])
export type DocSwitchMatch = typeof DocSwitchMatch.Type

/** One quick-switcher candidate: a doc the caller may read and the text that matched. */
export const DocSwitchHit = Schema.Struct({
  docId: DocId,
  title: Schema.String,
  icon: Schema.NullOr(Schema.String),
  projectId: Schema.NullOr(ProjectId),
  /** The project's key, for the doc's URL; `null` in the space. */
  projectKey: Schema.NullOr(Schema.String),
  match: DocSwitchMatch,
  /** The title, alias or heading text that matched. */
  text: Schema.String,
  updatedAt: Schema.Date,
})
export type DocSwitchHit = typeof DocSwitchHit.Type

/**
 * Markdown export flavour: `portable` is plain Obsidian-compatible Markdown; `lossless` adds the
 * ids (links, block ids, mentions) that make a re-import identical.
 */
export const MarkdownMode = Schema.Literals(["portable", "lossless"])
export type MarkdownMode = typeof MarkdownMode.Type

export const DocAnchorKind = Schema.Literals(["heading", "block"])
export type DocAnchorKind = typeof DocAnchorKind.Type

/** A heading or block of a doc that `[[Doc#Heading]]` and `[[Doc#^id]]` links point at. */
export const DocAnchor = Schema.Struct({
  /** The block's stable id: a heading link's anchor, or a block link's anchor after `^`. */
  anchorId: Schema.String,
  kind: DocAnchorKind,
  /** The heading text, or the start of the block's text. */
  text: Schema.String,
  /** Order in the doc, from 0. */
  position: Schema.Int,
})
export type DocAnchor = typeof DocAnchor.Type

export const DocPreviewQuery = Schema.Struct({
  /** A heading id, or `^` and a block id; omitted for the start of the doc. */
  anchor: Schema.optional(Schema.String.check(Schema.isMaxLength(100))),
})
export type DocPreviewQuery = typeof DocPreviewQuery.Type

/**
 * What a link's hover card shows: the doc's live title and the linked section (a heading and its
 * blocks, one block, or the start of the doc), capped; `null` when the anchor is gone.
 */
export const DocPreview = Schema.Struct({
  docId: DocId,
  title: Schema.String,
  content: Schema.NullOr(RichDoc),
})
export type DocPreview = typeof DocPreview.Type

/** Links the title an unresolved `[[Title]]` names: an existing doc, or a new one. */
export const ResolveDocLinkInput = Schema.Struct({ title: DocTitle })
export type ResolveDocLinkInput = typeof ResolveDocLinkInput.Type

/** The doc unresolved links titled `title` now point at, and whether it was just created. */
export const ResolvedDocLink = Schema.Struct({
  docId: DocId,
  title: Schema.String,
  created: Schema.Boolean,
})
export type ResolvedDocLink = typeof ResolvedDocLink.Type

/**
 * Entity lookup for mention and link chips. Invisible and missing entities both come back
 * `restricted`, untitled, so the two cannot be told apart.
 */
export const EntityRef = Schema.Struct({
  id: EntityId,
  type: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  key: Schema.optionalKey(Schema.String),
  projectKey: Schema.optionalKey(Schema.String),
  number: Schema.optionalKey(Schema.Int),
  channelId: Schema.optionalKey(EntityId),
  /** ISO date-time of an event's start, for deep links to its day. */
  startsAt: Schema.optionalKey(Schema.String),
  restricted: Schema.Boolean,
  deleted: Schema.Boolean,
})
export type EntityRef = typeof EntityRef.Type

export const ResolveEntitiesInput = Schema.Struct({
  ids: Schema.Array(EntityId).check(Schema.isMaxLength(200)),
})
export type ResolveEntitiesInput = typeof ResolveEntitiesInput.Type

/** A source referencing the target, listed once however many ways it does. */
export const Backlink = Schema.Struct({
  sourceId: EntityId,
  sourceType: Schema.String,
  sourceTitle: Schema.String,
  /** Every way the source references the target (mention, wikilink, embed, …), each once. */
  kinds: Schema.Array(ReferenceKind),
  /** The text around the source's most recent reference. */
  snippet: Schema.String,
  updatedAt: Schema.Date,
})
export type Backlink = typeof Backlink.Type

export const BacklinkGroup = Schema.Struct({
  type: Schema.String,
  items: Schema.Array(Backlink),
})
export type BacklinkGroup = typeof BacklinkGroup.Type

/** Most targets one embeds read takes: a doc's embeds are fetched in batches of this size. */
export const EMBEDS_MAX = 50

/** What a `![[…]]` embed shows: an entity, and for a doc, a heading id or `^` and a block id. */
export const EmbedTarget = Schema.Struct({
  targetId: EntityId,
  anchor: Schema.NullOr(Schema.String.check(Schema.isMaxLength(200))),
})
export type EmbedTarget = typeof EmbedTarget.Type

export const ReadEmbedsInput = Schema.Struct({
  targets: Schema.Array(EmbedTarget).check(Schema.isMaxLength(EMBEDS_MAX)),
})
export type ReadEmbedsInput = typeof ReadEmbedsInput.Type

/**
 * A target the caller cannot see, or one that does not exist or was deleted: the same answer for
 * all of them, so an embed never tells whether a hidden id exists.
 */
export const EmbedUnavailable = Schema.TaggedStruct("EmbedUnavailable", {
  targetId: EntityId,
  anchor: Schema.NullOr(Schema.String),
})

/**
 * A doc, a heading's section of it or one of its blocks, as ProseMirror JSON. `content` is null when
 * the doc has no heading or block with the anchor any more.
 */
export const DocEmbed = Schema.TaggedStruct("DocEmbed", {
  targetId: EntityId,
  anchor: Schema.NullOr(Schema.String),
  title: Schema.String,
  /** The doc's project key, for its route; null for a workspace-space doc. */
  projectKey: Schema.NullOr(Schema.String),
  /** The anchored heading's text, when the anchor names a heading. */
  heading: Schema.NullOr(Schema.String),
  content: Schema.NullOr(RichDoc),
})

/** A task, event, file, person or channel, shown as a card. */
export const EntityEmbed = Schema.TaggedStruct("EntityEmbed", {
  targetId: EntityId,
  anchor: Schema.NullOr(Schema.String),
  type: Schema.String,
  title: Schema.String,
  key: Schema.optionalKey(Schema.String),
  projectKey: Schema.optionalKey(Schema.String),
  number: Schema.optionalKey(Schema.Int),
  channelId: Schema.optionalKey(EntityId),
  /** ISO date-time of an event's start. */
  startsAt: Schema.optionalKey(Schema.String),
  /** A file's media type, so images render inline. */
  mime: Schema.optionalKey(Schema.String),
})

export const EmbedContent = Schema.Union([EmbedUnavailable, DocEmbed, EntityEmbed])
export type EmbedContent = typeof EmbedContent.Type
