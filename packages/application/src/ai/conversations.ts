/**
 * The signed-in person's assistant state: conversations, auto-approve preferences and standing.
 * Conversations are private to their owner, so every read filters by the actor and every write
 * is a command that checks the same ownership.
 */
import { CurrentActor } from "@audit/domain/actor"
import type { AiConversation as AiConversationRow } from "@audit/domain/ai/schema"
import {
  AiConversation,
  AiConversationDetail,
  AiMessage,
  AiPreferences,
  AiStatus,
  CreateConversationInput,
} from "@audit/domain/ai/schema"
import { AiUnavailable } from "@audit/domain/ai/errors"
import { Forbidden, NotFound, ValidationError } from "@audit/domain/errors"
import { AiConversationId, type EntityId, type UserId } from "@audit/domain/ids"
import { Effect, Schema, Stream } from "effect"
import { Authz } from "../authz.ts"
import * as Command from "../command.ts"
import { readAiSettings } from "./settings.ts"
import { loadAiContext } from "./guard.ts"
import { AiConversationStore, AiUsageStore } from "./ports.ts"
import { findTool } from "./tools.ts"
import { visibleHistory } from "./history.ts"
import { type AiPartRow, chatTurn } from "./assistant.ts"

const LIST_LIMIT = 50

/** The signed-in user; the assistant is for people only. */
const currentUserId = Effect.gen(function* () {
  const actor = yield* CurrentActor
  if (actor._tag !== "user") {
    return yield* new Forbidden({ action: "ai.use", message: "Only people can use the assistant" })
  }
  return actor.userId
})

const toConversation = (row: {
  readonly id: string
  readonly title: string
  readonly contextEntityId: string | null
  readonly updatedAt: Date
}): AiConversationRow =>
  Schema.decodeUnknownSync(AiConversation)({
    id: row.id,
    title: row.title,
    contextEntityId: row.contextEntityId,
    updatedAt: row.updatedAt,
  })

/** Fails NotFound unless the conversation exists and belongs to `userId`. */
const ownConversation = (userId: UserId, conversationId: AiConversationId) =>
  Effect.gen(function* () {
    const store = yield* AiConversationStore
    const row = yield* store.findOwnConversation(userId, conversationId)
    if (row === undefined) {
      return yield* new NotFound({ entity: "ai_conversation", id: conversationId })
    }
    return toConversation(row)
  })

/** Stores a new conversation for `userId`. */
const startConversation = (userId: UserId, title: string, contextEntityId: EntityId | null) =>
  Effect.gen(function* () {
    const store = yield* AiConversationStore
    const id = Schema.decodeUnknownSync(AiConversationId)(crypto.randomUUID())
    const now = new Date()
    yield* store.insertConversation({
      id,
      userId,
      title,
      contextEntityId,
      createdAt: now,
      updatedAt: now,
    })
    return toConversation({ id, title, contextEntityId, updatedAt: now })
  })

export const createConversation = Command.make("ai.conversation.create", {
  input: CreateConversationInput,
  output: AiConversation,
  authorize: () => Effect.void,
  run: (input) =>
    Effect.gen(function* () {
      const userId = yield* currentUserId
      yield* loadAiContext(userId, "assistant")
      const contextEntityId = input.contextEntityId ?? null
      // The page the conversation starts from: something the person cannot see answers
      // `NotFound`, exactly like something missing.
      if (contextEntityId !== null) {
        const authz = yield* Authz
        yield* authz.requireOn("entity.read", contextEntityId)
      }
      return yield* startConversation(userId, input.title ?? "", contextEntityId)
    }),
})

/**
 * The conversation that holds a one-shot AI action's proposals (board triage, task breakdown).
 * The action already passed its own feature's gate, so the assistant switch does not apply.
 */
export const createActionConversation = Command.make("ai.conversation.create", {
  input: Schema.Struct({ title: Schema.String }),
  output: AiConversation,
  authorize: () => Effect.void,
  run: ({ title }) =>
    Effect.gen(function* () {
      const userId = yield* currentUserId
      return yield* startConversation(userId, title, null)
    }),
})

export const deleteConversation = Command.make("ai.conversation.delete", {
  input: Schema.Struct({ conversationId: AiConversationId }),
  output: Schema.Void,
  authorize: () => Effect.void,
  run: (input) =>
    Effect.gen(function* () {
      const userId = yield* currentUserId
      yield* ownConversation(userId, input.conversationId)
      const store = yield* AiConversationStore
      yield* store.deleteConversation(input.conversationId)
    }),
})

export const listConversations = Effect.gen(function* () {
  const userId = yield* currentUserId
  const store = yield* AiConversationStore
  const rows = yield* store.listConversations(userId, LIST_LIMIT)
  return rows.map(toConversation)
})

export const conversationDetail = (conversationId: AiConversationId) =>
  Effect.gen(function* () {
    const userId = yield* currentUserId
    const conversation = yield* ownConversation(userId, conversationId)
    const store = yield* AiConversationStore
    const rows = yield* visibleHistory(yield* store.listMessages(conversationId))
    // Parts are stored with a `type` key; the domain schema tags them with `_tag`.
    const messages = rows.map((row) =>
      Schema.decodeUnknownSync(AiMessage)({
        ...row,
        parts: (row.parts as ReadonlyArray<AiPartRow>).map(({ type, ...part }) => ({
          ...part,
          _tag: type,
        })),
      }),
    )
    return Schema.decodeUnknownSync(AiConversationDetail)({ conversation, messages })
  })

const monthStart = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))

export const aiStatus = Effect.gen(function* () {
  const userId = yield* currentUserId
  const settings = yield* readAiSettings
  const authz = yield* Authz
  const role = yield* authz.workspaceRole(userId)
  const usage = yield* AiUsageStore
  const usedTokens = yield* usage.tokensUsedSince(userId, monthStart(new Date()))
  return Schema.decodeUnknownSync(AiStatus)({
    enabled: settings.enabled,
    allowed: settings.enabled && role !== null && settings.allowedRoles.includes(role),
    features: settings.features,
    monthlyTokenBudget: settings.monthlyTokenBudget,
    usedTokens,
    hasProvider: settings.defaultProviderId !== null,
  })
})

export const aiPreferences = Effect.gen(function* () {
  const userId = yield* currentUserId
  const store = yield* AiConversationStore
  const tools = yield* store.findAutoApproveTools(userId)
  return { autoApproveTools: [...(tools ?? [])] }
})

/** Only tools marked auto-approvable can be switched on; the rest always need approval. */
export const updatePreferences = Command.make("ai.preferences.update", {
  input: AiPreferences,
  output: AiPreferences,
  authorize: () => Effect.void,
  run: (input) =>
    Effect.gen(function* () {
      const userId = yield* currentUserId
      for (const name of input.autoApproveTools) {
        const tool = findTool(name)
        if (tool === undefined || tool.kind !== "write" || !tool.autoApprovable) {
          return yield* new ValidationError({
            message: `${name} cannot be auto-approved`,
            field: "autoApproveTools",
          })
        }
      }
      const store = yield* AiConversationStore
      const autoApproveTools = [...new Set(input.autoApproveTools)]
      yield* store.saveAutoApproveTools(userId, autoApproveTools)
      return { autoApproveTools }
    }),
})

/** Runs one turn to completion for the HTTP chat endpoint, folding the stream into its result. */
export const sendChat = (input: {
  readonly conversationId: AiConversationId
  readonly text: string
}) =>
  Effect.gen(function* () {
    const events = yield* chatTurn(input).pipe(Stream.runCollect)
    const failure = events.find((event) => event._tag === "ai.chat.error")
    if (failure !== undefined && failure._tag === "ai.chat.error") {
      return yield* new AiUnavailable({ message: failure.message })
    }
    const proposals = events.flatMap((event) =>
      event._tag === "ai.chat.proposal" ? [event.proposalId] : [],
    )
    const detail = yield* conversationDetail(input.conversationId)
    return { messages: detail.messages, proposals }
  })
