import { afterAll, beforeAll, expect, test } from "bun:test"
import { chatTurn } from "@audit/application/ai/assistant"
import { createConversation } from "@audit/application/ai/conversations"
import { AiModels, type AiModelsShape } from "@audit/application/ai/models"
import { approveProposal, proposeChange } from "@audit/application/ai/proposals"
import {
  createTaskRequest,
  docEditRequest,
  draftMessageRequest,
} from "@audit/application/ai/tool-commands"
import { createChannel } from "@audit/application/chat/commands"
import { importDoc, setDocRestricted } from "@audit/application/docs/commands"
import { createProject } from "@audit/application/projects/commands"
import { defaultBoardId } from "@audit/application/projects/read"
import { createTask } from "@audit/application/tasks/commands"
import { type Actor, CurrentActor } from "@audit/domain/actor"
import { WORKSPACE_SPACE_ID } from "@audit/domain/docs/schema"
import type { AiConversationId, ChannelId, ColumnId, DocId, EntityId } from "@audit/domain/ids"
import { aiMessages, aiProviders, aiSettings, boardColumns, docs } from "@audit/db/schema"
import { extractLinks } from "@audit/editor/links"
import { markdownToJson } from "@audit/editor/markdown"
import { Db } from "@audit/infrastructure/database"
import { fakeEmbeddingModel, fakeLanguageModel } from "@audit/infrastructure/ai/fake"
import { makeTestDatabase, type TestDatabase, type TestServices } from "@audit/testkit/database"
import { addPerson, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { and, eq } from "drizzle-orm"
import { Effect, Stream } from "effect"

const FEATURES = {
  assistant: true,
  semantic_search: true,
  summaries: true,
  doc_upkeep: true,
  editor: true,
  chat: true,
  board: true,
  calendar: true,
}

let database: TestDatabase
let owner: Person
let member: Person
let notesId: DocId
let roadmapId: DocId
let secretId: DocId
let columnId: ColumnId
let taskId: EntityId
let hiddenTaskId: EntityId
let channelId: ChannelId
let hiddenChannelId: ChannelId

const spaceId = WORKSPACE_SPACE_ID as EntityId

const models = (reply: string): AiModelsShape => ({
  language: () => fakeLanguageModel(() => ({ text: reply })),
  embedding: () => fakeEmbeddingModel({ dimensions: 1536 }),
})

const runWith = <A, E>(
  actor: Actor,
  reply: string,
  effect: Effect.Effect<A, E, TestServices | CurrentActor | AiModels>,
) =>
  database.runtime.runPromise(
    effect.pipe(
      Effect.provideService(CurrentActor, actor),
      Effect.provideService(AiModels, models(reply)),
    ),
  )

const importAt = (title: string, markdown: string) =>
  runAs(
    database,
    owner.actor,
  )(importDoc.execute({ parentId: spaceId, title, markdown })).then((doc) => doc.id as DocId)

/** The wikilink targets in `json`, by title. */
const targetsOf = (json: unknown) =>
  Object.fromEntries(
    extractLinks(json).map((link) => [
      link.title,
      { targetType: link.targetType, targetId: link.targetId, anchor: link.anchor },
    ]),
  )

/** A field of a stored command input. */
const fieldOf = (input: unknown, key: string): unknown =>
  typeof input === "object" && input !== null ? Reflect.get(input, key) : undefined

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  member = await addPerson(database, owner, "Mia Lund", "member")
  await runAs(
    database,
    owner.actor,
  )(
    Effect.gen(function* () {
      const db = yield* Db
      const [provider] = yield* db
        .insert(aiProviders)
        .values({ kind: "openai", name: "Test", chatModel: "chat-test" })
        .returning({ id: aiProviders.id })
        .pipe(Effect.orDie)
      yield* db
        .insert(aiSettings)
        .values({
          id: 1,
          enabled: true,
          defaultProviderId: provider!.id,
          allowedRoles: ["owner", "admin", "member", "guest"],
          features: FEATURES,
        })
        .onConflictDoNothing()
        .pipe(Effect.orDie)
    }),
  )
  notesId = await importAt("Notes", "Nothing linked yet.")
  roadmapId = await importAt("Roadmap", "# Goals ^goals1\n\nShip it.")
  secretId = await importAt("Secret plan", "Only the owner reads this.")
  await runAs(
    database,
    owner.actor,
  )(setDocRestricted.execute({ docId: secretId, restricted: true }))

  const open = await runAs(
    database,
    owner.actor,
  )(createProject.execute({ key: "WIK", name: "Wiki", visibility: "workspace" }))
  const boardId = (await runAs(database, owner.actor)(defaultBoardId(open.id as never)))!
  taskId = (await runAs(database, owner.actor)(createTask.execute({ boardId, title: "Ship it" })))
    .id as EntityId
  columnId = await runAs(
    database,
    owner.actor,
  )(
    Effect.gen(function* () {
      const db = yield* Db
      const [column] = yield* db
        .select({ id: boardColumns.id })
        .from(boardColumns)
        .where(eq(boardColumns.boardId, boardId))
        .limit(1)
        .pipe(Effect.orDie)
      return column!.id as ColumnId
    }),
  )
  const hidden = await runAs(
    database,
    owner.actor,
  )(createProject.execute({ key: "HID", name: "Hidden", visibility: "restricted" }))
  const hiddenBoardId = (await runAs(database, owner.actor)(defaultBoardId(hidden.id as never)))!
  hiddenTaskId = (
    await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId: hiddenBoardId, title: "Quiet task" }))
  ).id as EntityId
  channelId = (
    await runAs(database, owner.actor)(createChannel.execute({ name: "launch", kind: "public" }))
  ).id as ChannelId
  hiddenChannelId = (
    await runAs(
      database,
      owner.actor,
    )(createChannel.execute({ name: "boardroom", kind: "private" }))
  ).id as ChannelId
}, 60_000)

afterAll(() => database.drop())

test("a doc edit links the docs the proposer can see; hidden and spoofed targets stay unresolved", async () => {
  const markdown = `See [[Roadmap#Goals]], [[Secret plan]] and [[Spoof]]<!--audit:doc:${secretId}-->.`
  const conversation = await runAs(
    database,
    member.actor,
  )(createConversation.execute({ title: "Links" }))
  const draft = await runAs(database, member.actor)(docEditRequest({ docId: notesId, markdown }))
  const outcome = await runAs(
    database,
    member.actor,
  )(
    proposeChange.execute({
      ...draft,
      tool: "propose_doc_edit",
      autoApprovable: false,
      conversationId: conversation.id as AiConversationId,
    }),
  )
  await runAs(database, member.actor)(approveProposal.execute({ proposalId: outcome.proposalId }))

  const [row] = await runAs(
    database,
    owner.actor,
  )(
    Effect.gen(function* () {
      const db = yield* Db
      return yield* db.select().from(docs).where(eq(docs.id, notesId)).pipe(Effect.orDie)
    }),
  )
  const links = targetsOf(row?.content)
  expect(links["Roadmap"]).toEqual({ targetType: "doc", targetId: roadmapId, anchor: "goals1" })
  expect(links["Secret plan"]?.targetId).toBeNull()
  expect(links["Spoof"]?.targetId).toBeNull()
  expect(JSON.stringify(draft.input)).not.toContain(secretId)

  // The same Markdown proposed by someone who can see the doc links it.
  const ownDraft = await runAs(database, owner.actor)(docEditRequest({ docId: notesId, markdown }))
  expect(JSON.stringify(ownDraft.input)).toContain(secretId)
})

test("a task description links tasks by key and people by name among what the proposer sees", async () => {
  const draft = await runAs(
    database,
    member.actor,
  )(
    createTaskRequest({
      columnId,
      title: "Follow up",
      description: "After [[WIK-1]], not [[HID-1]]; ask [[@Owner]] and read [[Roadmap]].",
    }),
  )
  const links = targetsOf(fieldOf(draft.input, "description"))
  expect(links["Ship it"]).toEqual({ targetType: "task", targetId: taskId, anchor: null })
  expect(links["HID-1"]?.targetId).toBeNull()
  expect(links["Owner"]).toEqual({ targetType: "user", targetId: owner.userId, anchor: null })
  expect(links["Roadmap"]?.targetId).toBe(roadmapId)
  expect(JSON.stringify(draft.input)).not.toContain(hiddenTaskId)
})

test("a drafted message links channels the proposer belongs to and no others", async () => {
  const draft = await runAs(
    database,
    member.actor,
  )(
    draftMessageRequest({
      channelId,
      text: "Moving this to [[~launch]], not [[~boardroom]].",
    }),
  )
  const links = targetsOf(fieldOf(draft.input, "body"))
  expect(links["launch"]).toEqual({ targetType: "channel", targetId: channelId, anchor: null })
  expect(links["boardroom"]?.targetId).toBeNull()
  expect(JSON.stringify(draft.input)).not.toContain(hiddenChannelId)
})

test("an assistant reply is stored with its wikilinks resolved for the person it answers", async () => {
  const conversation = await runAs(
    database,
    member.actor,
  )(createConversation.execute({ title: "Reply" }))
  await runWith(
    member.actor,
    "Start with [[Roadmap#Goals]]; [[Secret plan]] is not mine to show.",
    chatTurn({ conversationId: conversation.id, text: "Where do I start?" }).pipe(
      Stream.runCollect,
    ),
  )
  const [stored] = await runAs(
    database,
    owner.actor,
  )(
    Effect.gen(function* () {
      const db = yield* Db
      return yield* db
        .select({ parts: aiMessages.parts })
        .from(aiMessages)
        .where(
          and(eq(aiMessages.conversationId, conversation.id), eq(aiMessages.role, "assistant")),
        )
        .pipe(Effect.orDie)
    }),
  )
  const parts: ReadonlyArray<unknown> = Array.isArray(stored?.parts) ? stored.parts : []
  const text = String(fieldOf(parts[0], "text") ?? "")
  const links = targetsOf(markdownToJson(text))
  expect(links["Roadmap"]).toEqual({ targetType: "doc", targetId: roadmapId, anchor: "goals1" })
  expect(links["Secret plan"]?.targetId).toBeNull()
  expect(text).not.toContain(secretId)
})
