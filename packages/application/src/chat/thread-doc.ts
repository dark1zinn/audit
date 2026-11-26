/**
 * Thread to doc: kept out of `commands.ts` so chat does not import the docs commands, which import
 * project commands, which import chat (`createProject` creates the project channel).
 */
import { ThreadToDocInput, CreatedFromMessage } from "@audit/domain/chat/schema"
import { MessageId as MessageIdSchema } from "@audit/domain/ids"
import { jsonToState } from "@audit/editor/ydoc"
import { Effect, Schema } from "effect"
import * as Command from "../command.ts"
import { currentUser } from "../current-user.ts"
import { createDoc } from "../docs/commands.ts"
import { saveDocContent } from "../docs/content.ts"
import { record } from "../trail.ts"
import { entityOf, invalid, threadAuthorize } from "./commands.ts"
import { MessageStore } from "./ports.ts"
import { messageRow, threadRootOf } from "./queries.ts"

/** The workspace space entity, which parents docs that live outside any project. */
const spaceEntity = () =>
  Effect.gen(function* () {
    const messageStore = yield* MessageStore
    const id = yield* messageStore.findSpaceEntityId()
    if (id === undefined) return yield* invalid("No space to put this doc in", "projectId")
    return id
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
      const source = yield* messageStore.findMessageContent(rootId)
      const replies = yield* messageStore.listLiveReplyBodies(rootId)
      const first = source?.deletedAt === null ? source : undefined
      const title = (input.title?.trim() || first?.bodyText.trim().slice(0, 120) || "Thread").slice(
        0,
        300,
      )
      const parentId = input.projectId ? entityOf(input.projectId) : yield* spaceEntity()
      const doc = yield* createDoc.execute({ parentId, title })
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
