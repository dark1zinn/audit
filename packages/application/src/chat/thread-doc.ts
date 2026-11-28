/**
 * Thread to doc: kept out of `commands.ts` so chat does not import the docs commands, which import
 * project commands, which import chat (`createProject` creates the project channel).
 *
 * A DM or group DM thread never becomes a doc. A private channel's thread becomes a restricted doc
 * only the channel's members can open; a public or project channel's thread, an ordinary doc.
 */
import { ThreadToDocInput, CreatedFromMessage } from "@audit/domain/chat/schema"
import type { DocNode } from "@audit/domain/docs/schema"
import type { ChannelId, UserId } from "@audit/domain/ids"
import { MessageId as MessageIdSchema } from "@audit/domain/ids"
import { jsonToState } from "@audit/editor/ydoc"
import { Effect, Schema } from "effect"
import * as Command from "../command.ts"
import { currentUser } from "../current-user.ts"
import { createDoc } from "../docs/commands.ts"
import { saveDocContent } from "../docs/content.ts"
import { DocsStore } from "../docs/ports.ts"
import { touchEntity } from "../entities.ts"
import { emit, record } from "../trail.ts"
import { entityOf, invalid, threadAuthorize } from "./commands.ts"
import { ChatReads, MessageStore } from "./ports.ts"
import { channelRow, messageRow, threadRootOf } from "./queries.ts"

/** The workspace space entity, which parents docs that live outside any project. */
const spaceEntity = () =>
  Effect.gen(function* () {
    const messageStore = yield* MessageStore
    const id = yield* messageStore.findSpaceEntityId()
    if (id === undefined) return yield* invalid("No space to put this doc in", "projectId")
    return id
  })

/**
 * Restricts a new doc to the members of the channel it came from: the person converting the thread
 * manages it, the other members edit it.
 */
const restrictToMembers = (doc: DocNode, channelId: ChannelId, userId: UserId) =>
  Effect.gen(function* () {
    const docs = yield* DocsStore
    const reads = yield* ChatReads
    const members = yield* reads.listMembers(channelId)
    for (const member of members) {
      yield* docs.insertAccess({
        docId: doc.id,
        principal: { principalType: "user", principalId: member.userId, principalRole: null },
        role: member.userId === userId ? "manager" : "editor",
        grantedBy: userId,
      })
    }
    const version = yield* touchEntity(doc.id, { restricted: true })
    yield* record({
      action: "doc.restrict",
      entityId: doc.id,
      entityType: "doc",
      projectId: doc.projectId,
      details: { restricted: true, channelId, members: members.map((member) => member.userId) },
    })
    yield* emit({
      _tag: "DocChanged",
      kind: "access_changed",
      docId: doc.id,
      entityId: doc.id,
      projectId: doc.projectId,
      actorId: userId,
      version,
    })
  })

export const threadToDoc = Command.make("thread.to_doc", {
  input: Schema.Struct({ messageId: MessageIdSchema, ...ThreadToDocInput.fields }),
  output: CreatedFromMessage,
  authorize: (input) => threadAuthorize(input.messageId),
  run: (input) =>
    Effect.gen(function* () {
      const messageStore = yield* MessageStore
      const userId = yield* currentUser("thread.to_doc")
      const rootId = yield* threadRootOf(input.messageId)
      const root = yield* messageRow(rootId)
      const channel = yield* channelRow(root.channelId as ChannelId)
      if (channel.kind === "dm" || channel.kind === "group_dm") {
        return yield* invalid("Direct message threads cannot become docs")
      }
      const source = yield* messageStore.findMessageContent(rootId)
      const replies = yield* messageStore.listLiveReplyBodies(rootId)
      const first = source?.deletedAt === null ? source : undefined
      const title = (input.title?.trim() || first?.bodyText.trim().slice(0, 120) || "Thread").slice(
        0,
        300,
      )
      const parentId = input.projectId ? entityOf(input.projectId) : yield* spaceEntity()
      const doc = yield* createDoc.execute({ parentId, title })
      if (channel.kind === "private") {
        yield* restrictToMembers(doc, channel.id as ChannelId, userId)
      }
      const content = [
        ...(first?.body && typeof first.body === "object" && "content" in first.body
          ? (first.body.content as unknown[])
          : []),
        ...replies.flatMap((body) =>
          typeof body === "object" && body !== null && "content" in body
            ? (body.content as unknown[])
            : [],
        ),
      ]
      yield* saveDocContent.execute({
        docId: doc.id,
        ydocState: jsonToState({ type: "doc", content: content as never }),
      })
      yield* record({
        action: "thread.to_doc",
        entityId: entityOf(rootId),
        entityType: "message",
        details: { docId: doc.id, by: userId, channelId: root.channelId },
      })
      return { entityId: entityOf(doc.id), docId: doc.id }
    }),
})
