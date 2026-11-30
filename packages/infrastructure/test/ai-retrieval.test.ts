import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { rrf } from "@audit/application/ai/chunk"
import { runAiDigests, setAiDigest } from "@audit/application/ai/digest"
import { reviewDoc } from "@audit/application/ai/doc-upkeep"
import { AiModels, type AiModelsShape } from "@audit/application/ai/models"
import { retrieveContext } from "@audit/application/ai/retrieval"
import { syncEntity } from "@audit/application/ai/sync"
import { createDoc } from "@audit/application/docs/commands"
import { saveDocContent } from "@audit/application/docs/content"
import { openDailyNote } from "@audit/application/docs/daily"
import { addMembers } from "@audit/application/chat/commands"
import {
  createProject,
  grantProjectAccess,
  setBoardRestricted,
} from "@audit/application/projects/commands"
import { defaultBoardId } from "@audit/application/projects/read"
import { createTask } from "@audit/application/tasks/commands"
import { type Actor, CurrentActor } from "@audit/domain/actor"
import { WORKSPACE_SPACE_ID } from "@audit/domain/docs/schema"
import type { BoardId, DocId, EntityId, ProjectId, TaskId } from "@audit/domain/ids"
import { aiProviders, aiSettings, channels, comments, messages, references } from "@audit/db/schema"
import { Db } from "@audit/infrastructure/database"
import { type FakeReply, fakeLanguageModel, fakeVector } from "@audit/infrastructure/ai/fake"
import { jsonToState } from "@audit/editor/ydoc"
import { makeTestDatabase, type TestDatabase, type TestServices } from "@audit/testkit/database"
import { addPerson, type Person, runAs, setupWorkspace, system } from "@audit/testkit/fixtures"
import { eq } from "drizzle-orm"
import { Effect, Layer, Stream } from "effect"
import * as EmbeddingModel from "effect/ai/EmbeddingModel"
import * as LanguageModel from "effect/ai/LanguageModel"
import type * as Response from "effect/ai/Response"

const DIMS = 1536
const EMBED_A = "embed-a"
const EMBED_B = "embed-b"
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
let providerId: string
let secretProjectId: ProjectId
let secretBoardId: BoardId
let secretTaskId: TaskId
let digestProjectId: ProjectId
let digestChannelId: EntityId

const spaceId = WORKSPACE_SPACE_ID as EntityId

/** Embedding layer that counts the texts it is asked to embed. */
const countingEmbeddings = (counter: { inputs: number }) =>
  Layer.effect(
    EmbeddingModel.EmbeddingModel,
    EmbeddingModel.make({
      embedMany: (request) =>
        Effect.sync(() => {
          counter.inputs += request.inputs.length
          return {
            results: request.inputs.map((text) => [...fakeVector(text, DIMS)]),
            usage: { inputTokens: 0 },
          }
        }),
    }),
  )

const modelsWith = (
  reply: (prompt: string) => FakeReply,
  counter = { inputs: 0 },
): AiModelsShape => ({
  language: () => fakeLanguageModel(reply),
  embedding: () => countingEmbeddings(counter),
})

const quiet = (): FakeReply => ({ text: "{}" })

/**
 * A chat model that records, at each call, how many of the test database's connections sit idle
 * inside an open transaction: a caller holding one across the model call shows up here.
 */
const probingModels = (
  reply: () => FakeReply,
  idleInTransaction: Array<number>,
): AiModelsShape => ({
  language: () =>
    Layer.effect(
      LanguageModel.LanguageModel,
      LanguageModel.make({
        generateText: () =>
          Effect.promise(async (): Promise<Array<Response.PartEncoded>> => {
            const [row] = await database.superuser`
              select count(*)::int as n from pg_stat_activity
              where datname = current_database() and state like 'idle in transaction%'`
            idleInTransaction.push(Number(row?.n ?? 0))
            const answer = reply()
            return [
              { type: "text", text: answer.text },
              {
                type: "finish",
                reason: "stop",
                usage: { inputTokens: { total: 0 }, outputTokens: { total: 0 } },
              } as unknown as Response.PartEncoded,
            ]
          }),
        streamText: () => Stream.die("streamText is not used here"),
      }),
    ),
  embedding: () => countingEmbeddings({ inputs: 0 }),
})

const runWith = <A, E>(
  actor: Actor,
  models: AiModelsShape,
  effect: Effect.Effect<A, E, TestServices | CurrentActor | AiModels>,
) =>
  database.runtime.runPromise(
    effect.pipe(
      Effect.provideService(CurrentActor, actor),
      Effect.provideService(AiModels, models),
    ),
  )

const paragraph = (text: string) => ({
  type: "doc" as const,
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
})

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  member = await addPerson(database, owner, "Mia", "member")

  providerId = await runAs(
    database,
    owner.actor,
  )(
    Effect.gen(function* () {
      const db = yield* Db
      const [provider] = yield* db
        .insert(aiProviders)
        .values({
          kind: "openai",
          name: "Test",
          chatModel: "chat-test",
          embeddingModel: EMBED_A,
          embeddingDimensions: DIMS,
        })
        .returning({ id: aiProviders.id })
        .pipe(Effect.orDie)
      if (provider === undefined) return yield* Effect.die("provider insert returned no row")
      yield* db
        .insert(aiSettings)
        .values({
          id: 1,
          enabled: true,
          defaultProviderId: provider.id,
          embeddingProviderId: provider.id,
          allowedRoles: ["owner", "admin", "member", "guest"],
          features: FEATURES,
        })
        .onConflictDoUpdate({
          target: aiSettings.id,
          set: {
            enabled: true,
            defaultProviderId: provider.id,
            embeddingProviderId: provider.id,
            allowedRoles: ["owner", "admin", "member", "guest"],
            features: FEATURES,
          },
        })
        .pipe(Effect.orDie)
      return provider.id
    }),
  )

  const secret = await runAs(
    database,
    owner.actor,
  )(createProject.execute({ key: "SEC", name: "Secret", visibility: "restricted" }))
  secretProjectId = secret.id as ProjectId
  secretBoardId = (await runAs(database, owner.actor)(defaultBoardId(secretProjectId)))!
  const task = await runAs(
    database,
    owner.actor,
  )(createTask.execute({ boardId: secretBoardId, title: "Nightjar codename launch plan" }))
  secretTaskId = task.id as TaskId
  await runWith(owner.actor, modelsWith(quiet), syncEntity(secretTaskId))

  const digest = await runAs(
    database,
    owner.actor,
  )(createProject.execute({ key: "DIG", name: "Digest", visibility: "restricted" }))
  digestProjectId = digest.id as ProjectId
  const [digestChannel] = await runAs(
    database,
    owner.actor,
  )(
    Effect.gen(function* () {
      const db = yield* Db
      return yield* db
        .select({ id: channels.id })
        .from(channels)
        .where(eq(channels.projectId, digestProjectId))
        .pipe(Effect.orDie)
    }),
  )
  digestChannelId = digestChannel?.id as EntityId
  const boardId = (await runAs(database, owner.actor)(defaultBoardId(digestProjectId)))!
  await runAs(database, owner.actor)(createTask.execute({ boardId, title: "Ship the digest week" }))
})

afterAll(async () => {
  await database.drop()
})

describe("retrieval no-leak", () => {
  test("restricted content never appears in retrieval for a user without access", async () => {
    const outsider = await runWith(
      member.actor,
      modelsWith(quiet),
      retrieveContext("Nightjar codename", {}, { limit: 10 }),
    )
    expect(outsider.map((chunk) => chunk.entityId)).not.toContain(secretTaskId)

    const insider = await runWith(
      owner.actor,
      modelsWith(quiet),
      retrieveContext("Nightjar codename", {}, { limit: 10 }),
    )
    expect(insider.map((chunk) => chunk.entityId)).toContain(secretTaskId)
  })

  test("a personal daily note reaches retrieval for its owner only, never workspace admins", async () => {
    const note = await runAs(database, member.actor)(openDailyNote({ date: "2027-02-01" }))
    await runAs(
      database,
      member.actor,
    )(
      saveDocContent.execute({
        docId: note.id,
        ydocState: jsonToState(paragraph("Pangolin ledger reconciliation thoughts")),
      }),
    )
    await runWith(system, modelsWith(quiet), syncEntity(note.id as EntityId))
    const found = async (actor: Actor) =>
      (
        await runWith(
          actor,
          modelsWith(quiet),
          retrieveContext("Pangolin ledger", {}, { limit: 10 }),
        )
      ).map((chunk) => chunk.entityId as string)
    expect(await found(member.actor)).toContain(note.id)
    expect(await found(owner.actor)).not.toContain(note.id)
  })
})

describe("embedding sync", () => {
  test("unchanged chunks are not re-embedded", async () => {
    const counter = { inputs: 0 }
    await runWith(owner.actor, modelsWith(quiet, counter), syncEntity(secretTaskId))
    const afterFirst = counter.inputs
    await runWith(owner.actor, modelsWith(quiet, counter), syncEntity(secretTaskId))
    expect(counter.inputs).toBe(afterFirst)
  })

  test("changing the embedding model re-embeds existing chunks", async () => {
    const counter = { inputs: 0 }
    await runAs(
      database,
      owner.actor,
    )(
      Effect.gen(function* () {
        const db = yield* Db
        yield* db
          .update(aiProviders)
          .set({ embeddingModel: EMBED_B })
          .where(eq(aiProviders.id, providerId))
          .pipe(Effect.orDie)
      }),
    )
    await runWith(owner.actor, modelsWith(quiet, counter), syncEntity(secretTaskId))
    expect(counter.inputs).toBeGreaterThan(0)
  })
})

describe("reciprocal rank fusion", () => {
  test("an entity ranked high in both lists comes first", () => {
    const fused = rrf([
      ["a", "b"],
      ["a", "c"],
    ])
    expect(fused[0]?.key).toBe("a")
    expect(fused.map((item) => item.key).sort()).toEqual(["a", "b", "c"])
  })
})

describe("doc upkeep", () => {
  test("creates an AI-tagged open suggestion comment on the doc", async () => {
    const doc = await runAs(
      database,
      owner.actor,
    )(createDoc.execute({ parentId: spaceId, title: "Launch notes" }))
    const docId = doc.id as DocId
    await runAs(
      database,
      owner.actor,
    )(
      saveDocContent.execute({
        docId,
        ydocState: jsonToState(paragraph("Sprint 12 is due Friday.")),
      }),
    )
    await database.superuser`update entities set restricted = true where id = ${docId}`
    await database.superuser`
      insert into access_entries (resource_id, principal_type, principal_id, role)
      values (${docId}, 'user', ${owner.userId}, 'editor')`
    await runAs(
      database,
      owner.actor,
    )(
      Effect.gen(function* () {
        const db = yield* Db
        yield* db
          .insert(references)
          .values({ sourceId: docId, targetId: secretTaskId, kind: "link" })
          .pipe(Effect.orDie)
      }),
    )

    const reply = (): FakeReply => ({
      text: JSON.stringify({
        findings: [
          {
            quote: "Sprint 12 is due Friday",
            replacement: "Sprint 12 is due Monday",
            reason: "The linked plan moved the deadline to Monday.",
          },
        ],
      }),
    })
    await runWith(system, modelsWith(reply), reviewDoc(docId))

    const suggestions = await runAs(
      database,
      owner.actor,
    )(
      Effect.gen(function* () {
        const db = yield* Db
        return yield* db
          .select({ id: comments.id, ai: comments.ai })
          .from(comments)
          .where(eq(comments.targetId, docId))
          .pipe(Effect.orDie)
      }),
    )
    expect(suggestions).toHaveLength(1)
    expect(suggestions[0]?.ai?.["kind"]).toBe("doc_upkeep")
    expect(suggestions[0]?.ai?.["status"]).toBe("open")
  })

  test("a source a reader of the doc cannot see is not cited", async () => {
    const doc = await runAs(
      database,
      owner.actor,
    )(createDoc.execute({ parentId: spaceId, title: "Shared plan" }))
    const docId = doc.id as DocId
    await runAs(
      database,
      owner.actor,
    )(
      saveDocContent.execute({
        docId,
        ydocState: jsonToState(paragraph("Sprint 12 is due Friday.")),
      }),
    )
    await runAs(
      database,
      owner.actor,
    )(
      Effect.gen(function* () {
        const db = yield* Db
        yield* db
          .insert(references)
          .values({ sourceId: docId, targetId: secretTaskId, kind: "link" })
          .pipe(Effect.orDie)
      }),
    )

    const reply = (): FakeReply => ({
      text: JSON.stringify({
        findings: [
          {
            quote: "Sprint 12 is due Friday",
            replacement: "Sprint 12 is due Monday",
            reason: "The linked plan moved the deadline to Monday.",
          },
        ],
      }),
    })
    await runWith(system, modelsWith(reply), reviewDoc(docId))

    const suggestions = await runAs(
      database,
      owner.actor,
    )(
      Effect.gen(function* () {
        const db = yield* Db
        return yield* db
          .select({ id: comments.id })
          .from(comments)
          .where(eq(comments.targetId, docId))
          .pipe(Effect.orDie)
      }),
    )
    expect(suggestions).toHaveLength(0)
  })

  test("a personal daily note is never a source for a doc that admins read", async () => {
    const note = await runAs(database, member.actor)(openDailyNote({ date: "2027-02-02" }))
    await runAs(
      database,
      member.actor,
    )(
      saveDocContent.execute({
        docId: note.id,
        ydocState: jsonToState(paragraph("Sprint 12 moved to Monday, privately.")),
      }),
    )
    const doc = await runAs(
      database,
      member.actor,
    )(createDoc.execute({ parentId: spaceId, title: "Team plan" }))
    const docId = doc.id as DocId
    await runAs(
      database,
      member.actor,
    )(
      saveDocContent.execute({
        docId,
        ydocState: jsonToState(paragraph("Sprint 12 is due Friday.")),
      }),
    )
    await database.superuser`
      insert into "references" (source_id, target_id, kind) values (${docId}, ${note.id}, 'link')`

    const prompts: Array<string> = []
    const reply = (prompt: string): FakeReply => {
      prompts.push(prompt)
      return { text: JSON.stringify({ findings: [] }) }
    }
    await runWith(system, modelsWith(reply), reviewDoc(docId))
    // The author can see the note, but the doc's other readers (admins included) cannot.
    expect(prompts).toEqual([])
  })

  test("calls the model with no transaction open", async () => {
    const doc = await runAs(
      database,
      owner.actor,
    )(createDoc.execute({ parentId: spaceId, title: "Probe notes" }))
    const docId = doc.id as DocId
    await runAs(
      database,
      owner.actor,
    )(
      saveDocContent.execute({
        docId,
        ydocState: jsonToState(paragraph("Sprint 12 is due Friday.")),
      }),
    )
    await database.superuser`update entities set restricted = true where id = ${docId}`
    await database.superuser`
      insert into access_entries (resource_id, principal_type, principal_id, role)
      values (${docId}, 'user', ${owner.userId}, 'editor')`
    await database.superuser`
      insert into "references" (source_id, target_id, kind) values (${docId}, ${secretTaskId}, 'link')`
    const idle: Array<number> = []
    await runWith(system, probingModels(quiet, idle), reviewDoc(docId))
    expect(idle).toEqual([0])
  })
})

describe("weekly digest", () => {
  const digestMessages = () =>
    runAs(
      database,
      owner.actor,
    )(
      Effect.gen(function* () {
        const db = yield* Db
        return yield* db
          .select({ generatedBy: messages.generatedBy, authorId: messages.authorId })
          .from(messages)
          .where(eq(messages.channelId, digestChannelId))
          .pipe(Effect.orDie)
      }),
    ).then((rows) => rows.filter((row) => row.generatedBy === "ai_digest"))

  const digestReply = (): FakeReply => ({ text: JSON.stringify({ summary: "- One task changed" }) })

  test("posts nothing for a project that has not opted in", async () => {
    await runWith(system, modelsWith(digestReply), runAiDigests)
    expect(await digestMessages()).toHaveLength(0)
  })

  test("posts for a project that opted in, attributed to the person who enabled it", async () => {
    await runAs(
      database,
      owner.actor,
    )(setAiDigest.execute({ projectId: digestProjectId, enabled: true }))
    await runWith(system, modelsWith(digestReply), runAiDigests)
    const posted = await digestMessages()
    expect(posted).toHaveLength(1)
    expect(posted[0]?.authorId).toBe(owner.userId)
  })

  test("calls the model with no transaction open", async () => {
    const idle: Array<number> = []
    await runWith(system, probingModels(digestReply, idle), runAiDigests)
    expect(idle.length).toBeGreaterThan(0)
    expect(idle.every((count) => count === 0)).toBe(true)
  })

  test("leaves tasks under a restricted board out of the summary", async () => {
    const boardId = (await runAs(database, owner.actor)(defaultBoardId(digestProjectId)))!
    await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId, title: "Secret acquisition plan" }))
    await runAs(database, owner.actor)(setBoardRestricted.execute({ boardId, restricted: true }))
    const prompts: string[] = []
    await runWith(
      system,
      modelsWith((prompt) => {
        prompts.push(prompt)
        return digestReply()
      }),
      runAiDigests,
    )
    expect(prompts.join("\n")).not.toContain("Secret acquisition plan")
  })

  test("leaves out tasks that someone added to the channel cannot see", async () => {
    const project = await runAs(
      database,
      owner.actor,
    )(createProject.execute({ key: "DGG", name: "Digest guests", visibility: "restricted" }))
    const projectId = project.id as ProjectId
    const boardId = (await runAs(database, owner.actor)(defaultBoardId(projectId)))!
    await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId, title: "Roadmap for insiders" }))
    await runAs(database, owner.actor)(setAiDigest.execute({ projectId, enabled: true }))
    const [channel] = await database.superuser`
      select id from channels where project_id = ${projectId} and kind = 'public'`
    const guest = await addPerson(database, owner, "Gus", "guest")
    await runAs(
      database,
      owner.actor,
    )(addMembers.execute({ channelId: channel.id, userIds: [guest.userId] }))
    const digestPrompts = async () => {
      const prompts: Array<string> = []
      await runWith(
        system,
        modelsWith((prompt) => {
          prompts.push(prompt)
          return digestReply()
        }),
        runAiDigests,
      )
      return prompts.join("\n")
    }
    expect(await digestPrompts()).not.toContain("Roadmap for insiders")
    await runAs(
      database,
      owner.actor,
    )(
      grantProjectAccess.execute({
        projectId,
        principalType: "user",
        principalId: guest.userId,
        role: "viewer",
      }),
    )
    expect(await digestPrompts()).toContain("Roadmap for insiders")
  })
})
