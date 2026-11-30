/**
 * Ports of the AI context: reaching providers outside the model calls themselves, and the stores
 * behind settings, providers, usage, conversations, proposals, the embedding index, digests and
 * doc upkeep.
 */
import type { Actor } from "@audit/domain/actor"
import type { ProviderConfig } from "@audit/domain/ai/provider"
import type {
  AiFeature,
  AiFeatureFlags,
  AiProviderKind,
  AiSettingsInput,
  ConnectionTestResult,
} from "@audit/domain/ai/schema"
import type { EntityType } from "@audit/domain/entity"
import type { ValidationError } from "@audit/domain/errors"
import type {
  AiConversationId,
  AiProviderId,
  BoardId,
  ChannelId,
  ColumnId,
  CommentId,
  DocId,
  EntityId,
  MessageId,
  ProjectId,
  UserId,
} from "@audit/domain/ids"
import type { WorkspaceRole } from "@audit/domain/roles"
import { Context, type Effect } from "effect"

export interface AiProviderGatewayShape {
  /**
   * One short chat call through the provider. The outcome is a value, never a failure, so the
   * admin page can show why a provider is unreachable.
   */
  readonly testConnection: (config: ProviderConfig) => Effect.Effect<ConnectionTestResult>
  /** Rejects a base URL the outbound endpoint policy refuses; the message is shown to the admin. */
  readonly validateBaseUrl: (raw: string) => Effect.Effect<void, ValidationError>
}

export class AiProviderGateway extends Context.Service<AiProviderGateway, AiProviderGatewayShape>()(
  "@audit/application/AiProviderGateway",
) {}

// ---- settings and providers ----

/** The stored settings singleton; feature flags hold only the switches ever saved. */
export interface StoredAiSettings {
  readonly enabled: boolean
  readonly defaultProviderId: AiProviderId | null
  readonly embeddingProviderId: AiProviderId | null
  readonly allowedRoles: ReadonlyArray<WorkspaceRole>
  readonly monthlyTokenBudget: number | null
  readonly conversationRetentionDays: number
  readonly features: Partial<AiFeatureFlags>
}

export type AiProviderStatus = "untested" | "ok" | "failed"

/** A sealed API key: all three set, or all three null. */
export interface SealedKey {
  readonly keyCiphertext: string | null
  readonly keyNonce: string | null
  readonly keyLast4: string | null
}

/** A stored provider account. The key stays sealed. */
export interface ProviderRecord extends SealedKey {
  readonly id: AiProviderId
  readonly kind: AiProviderKind
  readonly name: string
  readonly baseUrl: string
  readonly chatModel: string
  /** Empty when the provider embeds nothing. */
  readonly embeddingModel: string
  /** 0 when the provider embeds nothing. */
  readonly embeddingDimensions: number
  readonly status: AiProviderStatus
  readonly lastTestedAt: Date | null
  readonly lastTestError: string | null
  readonly createdAt: Date
  readonly updatedAt: Date
}

export interface NewProvider extends SealedKey {
  readonly kind: AiProviderKind
  readonly name: string
  readonly baseUrl: string
  readonly chatModel: string
  readonly embeddingModel: string
  readonly embeddingDimensions: number
  readonly status: AiProviderStatus
}

export interface ProviderChanges extends Partial<SealedKey> {
  readonly name?: string
  readonly baseUrl?: string
  readonly chatModel?: string
  readonly embeddingModel?: string
  readonly embeddingDimensions?: number
  readonly status?: AiProviderStatus
  readonly lastTestedAt?: Date | null
  readonly lastTestError?: string | null
}

export interface AiConfigStoreShape {
  /** The settings singleton, or `undefined` when the workspace never saved AI settings. */
  readonly findSettings: Effect.Effect<StoredAiSettings | undefined>
  /** Upserts the settings singleton. */
  readonly saveSettings: (settings: AiSettingsInput) => Effect.Effect<void>
  readonly findProvider: (providerId: AiProviderId) => Effect.Effect<ProviderRecord | undefined>
  /** Every provider, by name. */
  readonly listProviders: Effect.Effect<ReadonlyArray<ProviderRecord>>
  readonly insertProvider: (provider: NewProvider) => Effect.Effect<ProviderRecord>
  /** Applies the changes and bumps `updatedAt`; `undefined` when the provider is gone. */
  readonly updateProvider: (
    providerId: AiProviderId,
    changes: ProviderChanges,
  ) => Effect.Effect<ProviderRecord | undefined>
  readonly deleteProvider: (providerId: AiProviderId) => Effect.Effect<void>
}

export class AiConfigStore extends Context.Service<AiConfigStore, AiConfigStoreShape>()(
  "@audit/application/AiConfigStore",
) {}

// ---- usage ----

/** Work recorded per model call. */
export type AiUsageFeature = AiFeature | "embedding" | "connection_test"

export interface UsageEntry {
  readonly userId: UserId | null
  readonly providerId: AiProviderId | null
  readonly feature: AiUsageFeature
  readonly model: string
  readonly inputTokens: number
  readonly outputTokens: number
}

/** `[start, end)` in UTC. */
export interface UsageRange {
  readonly start: Date
  readonly end: Date
}

export interface UsageTotals {
  readonly calls: number
  readonly inputTokens: number
  readonly outputTokens: number
}

/** Usage grouped by one key; `key`/`label` are null for system calls or removed providers. */
export interface UsageGroup extends UsageTotals {
  readonly key: string | null
  readonly label: string | null
}

export interface AiUsageStoreShape {
  /**
   * Must run inside `Transactions.withTransaction`. Serializes budget checks and reservations for
   * `userId` until the transaction ends, so concurrent calls see each other's reservations.
   */
  readonly lockUsage: (userId: UserId) => Effect.Effect<void>
  /** Input plus output tokens `userId` used since `start`, reservations included. */
  readonly tokensUsedSince: (userId: UserId, start: Date) => Effect.Effect<number>
  /** Inserts one call's usage row; returns its id. */
  readonly insertUsage: (entry: UsageEntry) => Effect.Effect<string>
  /** Replaces a reserved row's token counts with what the call used. */
  readonly settleUsage: (
    usageId: string,
    tokens: { readonly inputTokens: number; readonly outputTokens: number },
  ) => Effect.Effect<void>
  readonly usageTotals: (range: UsageRange) => Effect.Effect<UsageTotals>
  readonly usageByFeature: (range: UsageRange) => Effect.Effect<ReadonlyArray<UsageGroup>>
  /** Grouped by person, labelled with their name. */
  readonly usageByPerson: (range: UsageRange) => Effect.Effect<ReadonlyArray<UsageGroup>>
  /** Grouped by provider, labelled with its name. */
  readonly usageByProvider: (range: UsageRange) => Effect.Effect<ReadonlyArray<UsageGroup>>
}

export class AiUsageStore extends Context.Service<AiUsageStore, AiUsageStoreShape>()(
  "@audit/application/AiUsageStore",
) {}

// ---- conversations and preferences ----

export interface ConversationRecord {
  readonly id: AiConversationId
  readonly title: string
  readonly contextEntityId: string | null
  readonly updatedAt: Date
}

export interface NewConversation extends ConversationRecord {
  readonly userId: UserId
  readonly createdAt: Date
}

export type AiMessageRole = "user" | "assistant" | "tool"

/** A stored message; `parts` is the stored JSON (`AiPartRow`s with a `type` key). */
export interface StoredMessage {
  readonly id: string
  readonly role: AiMessageRole
  readonly parts: unknown
  readonly createdAt: Date
}

export interface NewMessage {
  readonly id: string
  readonly conversationId: AiConversationId
  readonly role: AiMessageRole
  readonly parts: ReadonlyArray<unknown>
}

export interface AiConversationStoreShape {
  /** The conversation when it exists and belongs to `userId`. */
  readonly findOwnConversation: (
    userId: UserId,
    conversationId: AiConversationId,
  ) => Effect.Effect<ConversationRecord | undefined>
  /** `userId`'s conversations, most recently active first. */
  readonly listConversations: (
    userId: UserId,
    limit: number,
  ) => Effect.Effect<ReadonlyArray<ConversationRecord>>
  readonly insertConversation: (conversation: NewConversation) => Effect.Effect<void>
  readonly deleteConversation: (conversationId: AiConversationId) => Effect.Effect<void>
  /** Deletes conversations idle for longer than `days` (messages cascade); returns how many. */
  readonly deleteConversationsIdleFor: (days: number) => Effect.Effect<number>
  /** The conversation's messages, oldest first. */
  readonly listMessages: (
    conversationId: AiConversationId,
  ) => Effect.Effect<ReadonlyArray<StoredMessage>>
  /** Inserts the message and marks the conversation active now. */
  readonly insertMessage: (message: NewMessage) => Effect.Effect<void>
  /** The tools `userId` lets run without a proposal, or `undefined` when never saved. */
  readonly findAutoApproveTools: (
    userId: UserId,
  ) => Effect.Effect<ReadonlyArray<string> | undefined>
  readonly saveAutoApproveTools: (
    userId: UserId,
    tools: ReadonlyArray<string>,
  ) => Effect.Effect<void>
}

export class AiConversationStore extends Context.Service<
  AiConversationStore,
  AiConversationStoreShape
>()("@audit/application/AiConversationStore") {}

// ---- proposals ----

export type ProposalStatus = "pending" | "approved" | "rejected" | "expired" | "failed"

export interface ProposalRecord {
  readonly id: string
  readonly userId: string
  readonly conversationId: string | null
  readonly command: string
  readonly input: unknown
  readonly preview: unknown
  readonly status: ProposalStatus
  readonly result: unknown
  readonly expiresAt: Date
  readonly decidedAt: Date | null
  readonly createdAt: Date
}

export interface NewProposal {
  readonly id: string
  readonly userId: UserId
  readonly conversationId: AiConversationId
  readonly command: string
  readonly input: unknown
  readonly preview: unknown
  readonly status: ProposalStatus
  readonly expiresAt: Date
}

export interface AiProposalStoreShape {
  readonly insertProposal: (proposal: NewProposal) => Effect.Effect<void>
  readonly findProposal: (proposalId: string) => Effect.Effect<ProposalRecord | undefined>
  /** The proposal when it exists and belongs to `userId`. */
  readonly findOwnProposal: (
    userId: UserId,
    proposalId: string,
  ) => Effect.Effect<ProposalRecord | undefined>
  /**
   * Like `findOwnProposal`, but must run inside `Transactions.withTransaction`; takes `FOR UPDATE`
   * so concurrent decisions on the same proposal run one after the other.
   */
  readonly lockOwnProposal: (
    userId: UserId,
    proposalId: string,
  ) => Effect.Effect<ProposalRecord | undefined>
  /** Records the decision: status, result and `decidedAt` now. */
  readonly decideProposal: (
    proposalId: string,
    status: ProposalStatus,
    result: unknown,
  ) => Effect.Effect<void>
  /** Marks pending proposals past `expiresAt` as expired. */
  readonly expirePendingProposals: (now: Date) => Effect.Effect<void>
  /** `userId`'s proposals, newest first, optionally for one conversation. */
  readonly listProposals: (
    userId: UserId,
    conversationId: AiConversationId | null,
    limit: number,
  ) => Effect.Effect<ReadonlyArray<ProposalRecord>>
}

export class AiProposalStore extends Context.Service<AiProposalStore, AiProposalStoreShape>()(
  "@audit/application/AiProposalStore",
) {}

// ---- embedding index ----

export interface IndexedEntity {
  readonly id: string
  readonly type: string
  readonly title: string
  readonly deletedAt: Date | null
}

export interface MessageSource {
  readonly bodyText: string
  readonly threadRootId: string | null
  readonly deletedAt: Date | null
}

export interface IndexedChunk {
  readonly chunk: number
  readonly text: string
  readonly hash: string
  /** The doc heading the chunk's section starts at; kept current even when the text is unchanged. */
  readonly anchor: string | null
  readonly heading: string | null
}

export interface ChunkVector {
  readonly chunk: number
  readonly hash: string
  readonly vector: ReadonlyArray<number>
}

/** Narrows chunk candidates: always indexable types, optionally one project and some types. */
export interface ChunkFilter {
  readonly indexableTypes: ReadonlyArray<string>
  readonly projectId?: ProjectId
  readonly types?: ReadonlyArray<EntityType>
}

/** One visible chunk with what its link needs. */
export interface ChunkCandidate {
  readonly entity_id: string
  readonly type: EntityType
  readonly title: string
  readonly chunk: number
  readonly text: string
  readonly project_id: string | null
  readonly project_key: string | null
  readonly task_number: number | null
  readonly channel_id: string | null
  /** The doc heading the chunk's section starts at: its block id and text (see `Chunk`). */
  readonly anchor: string | null
  readonly heading: string | null
}

export interface AiIndexStoreShape {
  /** The entity a message's chunks live in: its thread root, or the id itself. */
  readonly findIndexTarget: (entityId: string) => Effect.Effect<string>
  /** The entity row, deleted or not. */
  readonly findIndexedEntity: (entityId: string) => Effect.Effect<IndexedEntity | undefined>
  readonly findDocContent: (
    docId: string,
  ) => Effect.Effect<{ readonly content: unknown } | undefined>
  readonly findTaskDescription: (
    taskId: string,
  ) => Effect.Effect<{ readonly description: unknown } | undefined>
  /** Body text of the task's five newest live comments, newest first. */
  readonly listRecentTaskComments: (taskId: string) => Effect.Effect<ReadonlyArray<string>>
  readonly findMessageSource: (messageId: string) => Effect.Effect<MessageSource | undefined>
  /** Body text of the thread's live replies, oldest first. */
  readonly listThreadReplies: (rootId: string) => Effect.Effect<ReadonlyArray<string>>
  readonly findEventSource: (
    eventId: string,
  ) => Effect.Effect<{ readonly location: string; readonly description: unknown } | undefined>
  /** Live entity ids of the given types. */
  readonly listLiveEntityIds: (types: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<string>>
  readonly deleteAllEmbeddings: Effect.Effect<void>
  /** Retypes the vector column; `dimensions` is validated by the caller. */
  readonly setVectorDimensions: (dimensions: number) => Effect.Effect<void>
  /** Deletes the entity's chunks numbered `fromChunk` and above. */
  readonly deleteChunksFrom: (entityId: string, fromChunk: number) => Effect.Effect<void>
  /** Writes a chunk's text and hash; a changed hash clears its vector, an unchanged one keeps it. */
  readonly upsertChunk: (entityId: string, chunk: IndexedChunk) => Effect.Effect<void>
  /** `chunk:hash` keys of the entity's chunks embedded with `model`. */
  readonly listEmbeddedChunks: (
    entityId: string,
    model: string,
  ) => Effect.Effect<ReadonlyArray<{ readonly chunk: number; readonly hash: string }>>
  /** Stores a vector where the chunk's hash still matches. */
  readonly storeVector: (
    entityId: string,
    model: string,
    vector: ChunkVector,
  ) => Effect.Effect<void>
}

export class AiIndexStore extends Context.Service<AiIndexStore, AiIndexStoreShape>()(
  "@audit/application/AiIndexStore",
) {}

// ---- digests and doc upkeep ----

export interface DigestProject {
  readonly id: ProjectId
  readonly aiDigest: boolean
  readonly enabledBy: UserId | null
}

export interface NewDigestMessage {
  readonly id: MessageId
  readonly channelId: ChannelId
  readonly authorId: UserId
  /** Rich-text JSON. */
  readonly body: Record<string, unknown>
  readonly bodyText: string
}

export interface UpkeepDoc {
  readonly content: unknown
  readonly contentText: string
  readonly lastEditedBy: UserId | null
  readonly ownerUserId: UserId | null
}

export interface UpkeepSource {
  readonly id: EntityId
  readonly title: string
  readonly searchText: string
}

export interface NewSuggestion {
  readonly id: CommentId
  readonly docId: DocId
  readonly authorId: UserId
  readonly quote: string
  /** Rich-text JSON. */
  readonly body: Record<string, unknown>
  readonly bodyText: string
  readonly ai: Record<string, unknown>
}

export interface AiUpkeepStoreShape {
  /** Turns the digest on (recording who) or off. */
  readonly setProjectDigest: (
    projectId: ProjectId,
    enabled: boolean,
    enabledBy: UserId | null,
  ) => Effect.Effect<void>
  readonly findDigestProject: (projectId: ProjectId) => Effect.Effect<DigestProject | undefined>
  /** Projects that opted in to the digest. */
  readonly listDigestProjectIds: Effect.Effect<ReadonlyArray<ProjectId>>
  /** The project's oldest live public channel. */
  readonly findDigestChannel: (projectId: ProjectId) => Effect.Effect<ChannelId | undefined>
  /**
   * The project's live tasks changed since `since` that `viewer` can see and that have nothing
   * restricted between them and the project, newest first.
   */
  readonly listDigestTasks: (
    viewer: UserId,
    projectId: ProjectId,
    since: Date,
    limit: number,
  ) => Effect.Effect<ReadonlyArray<{ readonly id: EntityId; readonly title: string }>>
  readonly insertDigestMessage: (message: NewDigestMessage) => Effect.Effect<void>
  /** Docs whose content links to `entityId`. */
  readonly listDocsLinkingTo: (entityId: string) => Effect.Effect<ReadonlyArray<DocId>>
  /** The doc's content and project, deleted or not. */
  readonly findDoc: (docId: DocId) => Effect.Effect<
    | {
        readonly content: unknown
        readonly projectId: ProjectId | null
      }
    | undefined
  >
  /** The live doc with its text and possible suggestion authors. */
  readonly findUpkeepDoc: (docId: DocId) => Effect.Effect<UpkeepDoc | undefined>
  /** People who can see the entity (a doc, a channel). */
  readonly listReaders: (entityId: EntityId) => Effect.Effect<ReadonlyArray<UserId>>
  /** Live entities the doc links to that `viewer` can see. */
  readonly listLinkedSources: (
    viewer: UserId,
    docId: DocId,
  ) => Effect.Effect<ReadonlyArray<UpkeepSource>>
  /** The ids among `ids` that `viewer` can see. */
  readonly listVisibleIds: (
    viewer: UserId,
    ids: ReadonlyArray<EntityId>,
  ) => Effect.Effect<ReadonlyArray<EntityId>>
  /** Quotes of the doc's open upkeep suggestions. */
  readonly listOpenSuggestionQuotes: (docId: DocId) => Effect.Effect<ReadonlyArray<string>>
  readonly insertSuggestion: (suggestion: NewSuggestion) => Effect.Effect<void>
}

export class AiUpkeepStore extends Context.Service<AiUpkeepStore, AiUpkeepStoreShape>()(
  "@audit/application/AiUpkeepStore",
) {}

// ---- read models ----

/** How a write tool's preview names a live entity the viewer can see. */
export interface EntityLabel {
  readonly type: EntityType
  readonly title: string
  /** `KEY-12` for a task, otherwise null. */
  readonly taskKey: string | null
  /** The members' names of a DM or group DM, otherwise empty. */
  readonly dmMembers: ReadonlyArray<string>
  /** The project the entity sits in; null in the workspace space. */
  readonly projectId: ProjectId | null
}

/** What a wikilink names besides docs: a task by key, a person or a channel by name. */
export type NamedTargetType = "task" | "user" | "channel"

/** An entity a written `[[ENG-142]]`, `[[@name]]` or `[[~channel]]` may point at. */
export interface NamedTarget {
  readonly id: EntityId
  readonly type: NamedTargetType
  /** What the link names it by: the task key, the person's or the channel's name. */
  readonly name: string
  /** The entity's title, which the link stores as its last known title. */
  readonly title: string
}

export interface AiReadsShape {
  /**
   * Chunks of entities `viewer` can see whose entity matches `query` in full text, best first.
   */
  readonly fullTextChunks: (
    viewer: Actor,
    query: string,
    filter: ChunkFilter,
    limit: number,
  ) => Effect.Effect<ReadonlyArray<ChunkCandidate>>
  /** Chunks of entities `viewer` can see embedded with `model`, nearest to `vector` first. */
  readonly nearestChunks: (
    viewer: Actor,
    vector: ReadonlyArray<number>,
    model: string,
    filter: ChunkFilter,
    limit: number,
  ) => Effect.Effect<ReadonlyArray<ChunkCandidate>>
  /** A column with its board and project, when that board is live and `viewer` can see it. */
  readonly findColumn: (
    viewer: Actor,
    columnId: ColumnId,
  ) => Effect.Effect<
    | {
        readonly boardId: BoardId
        readonly name: string
        readonly boardTitle: string
        readonly projectId: ProjectId | null
      }
    | undefined
  >
  /** The label of an entity, when it is live and `viewer` can see it. */
  readonly findEntityLabel: (
    viewer: Actor,
    entityId: EntityId,
  ) => Effect.Effect<EntityLabel | undefined>
  /** Names of the workspace members among `userIds`; ids of non-members are left out. */
  readonly listMemberNames: (
    userIds: ReadonlyArray<UserId>,
  ) => Effect.Effect<ReadonlyArray<{ readonly id: UserId; readonly name: string }>>
  /**
   * A doc's title, plain text and stored JSON content, when the doc is live and `viewer` can see
   * it.
   */
  readonly findDocForEdit: (
    viewer: Actor,
    docId: DocId,
  ) => Effect.Effect<
    { readonly title: string; readonly text: string; readonly content: unknown } | undefined
  >
  /**
   * Live entities `viewer` can see that a wikilink names: tasks by key (`ENG-142`), people and
   * channels (not DMs) by name, compared ignoring case.
   */
  readonly listNamedTargets: (
    viewer: Actor,
    names: ReadonlyArray<{ readonly type: NamedTargetType; readonly name: string }>,
  ) => Effect.Effect<ReadonlyArray<NamedTarget>>
}

export class AiReads extends Context.Service<AiReads, AiReadsShape>()(
  "@audit/application/AiReads",
) {}
