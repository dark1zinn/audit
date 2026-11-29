import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { chatTurn } from "@audit/application/ai/assistant"
import {
  conversationDetail,
  createConversation,
  updatePreferences,
} from "@audit/application/ai/conversations"
import { REDACTED_OUTPUT } from "@audit/application/ai/history"
import { approveProposal, rejectProposal } from "@audit/application/ai/proposals"
import { AiModels, type AiModelsShape } from "@audit/application/ai/models"
import { AiConversationStore } from "@audit/application/ai/ports"
import {
  grantProjectAccess,
  revokeProjectAccess,
  createProject,
} from "@audit/application/projects/commands"
import { defaultBoardId } from "@audit/application/projects/read"
import { createTask } from "@audit/application/tasks/commands"
import { type Actor, CurrentActor } from "@audit/domain/actor"
import type { AiChatStreamMessage } from "@audit/domain/ai/schema"
import type { BoardId, ProjectId } from "@audit/domain/ids"
import {
  aiMessages,
  aiProviders,
  aiSettings,
  aiUsage,
  boardColumns,
  entities,
  tasks,
  trailEvents,
} from "@audit/db/schema"
import { Db } from "@audit/infrastructure/database"
import { fakeEmbeddingModel } from "@audit/infrastructure/ai/fake"
import { makeTestDatabase, type TestDatabase, type TestServices } from "@audit/testkit/database"
import { addPerson, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { and, eq } from "drizzle-orm"
import { Cause, Effect, Exit, Layer, Stream } from "effect"
import * as LanguageModel from "effect/ai/LanguageModel"
import type * as Response from "effect/ai/Response"

const DIMS = 1536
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
let projectId: ProjectId
let boardId: BoardId
let columnId: string
let providerId: string

/** One scripted model response: a list of stream parts. Each model call consumes one entry. */
type Script = ReadonlyArray<Response.StreamPartEncoded>

const finish = (inputTokens: number, outputTokens: number, reason: "stop" | "tool-calls") =>
  ({
    type: "finish",
    reason,
    usage: { inputTokens: { total: inputTokens }, outputTokens: { total: outputTokens } },
  }) as unknown as Response.StreamPartEncoded

const callTool = (name: string, params: unknown): Script => [
  {
    type: "tool-call",
    id: Bun.randomUUIDv7(),
    name,
    params,
  } as unknown as Response.StreamPartEncoded,
  finish(0, 0, "tool-calls"),
]

const sayText = (text: string, inputTokens = 0, outputTokens = 0): Script => [
  { type: "text-start", id: "t" } as unknown as Response.StreamPartEncoded,
  { type: "text-delta", id: "t", delta: text } as unknown as Response.StreamPartEncoded,
  { type: "text-end", id: "t" } as unknown as Response.StreamPartEncoded,
  finish(inputTokens, outputTokens, "stop"),
]

/** A chat model that replays `script` one entry per call and counts calls. */
const scripted = (script: ReadonlyArray<Script>, calls: { count: number }) =>
  Layer.effect(
    LanguageModel.LanguageModel,
    LanguageModel.make({
      generateText: () => Effect.die("generateText is not used by the assistant"),
      streamText: () =>
        Stream.suspend(() => {
          const entry = script[Math.min(calls.count, script.length - 1)] ?? []
          calls.count++
          return Stream.fromIterable(entry)
        }),
    }),
  )

const modelsWith = (script: ReadonlyArray<Script>, calls = { count: 0 }): AiModelsShape => ({
  language: () => scripted(script, calls),
  embedding: () => fakeEmbeddingModel({ dimensions: DIMS }),
})

const runAsActor = <A, E>(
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

const collect = (actor: Actor, models: AiModelsShape, conversationId: string, text: string) =>
  runAsActor(
    actor,
    models,
    chatTurn({ conversationId: conversationId as never, text }).pipe(Stream.runCollect),
  ).then((events) => Array.from(events) as Array<AiChatStreamMessage>)

const newConversation = (actor: Actor) =>
  runAs(database, actor)(createConversation.execute({ title: "Test" }))

const countTasks = (title: string) =>
  runAs(
    database,
    owner.actor,
  )(
    Effect.gen(function* () {
      const db = yield* Db
      const rows = yield* db
        .select({ id: tasks.id })
        .from(tasks)
        .innerJoin(entities, eq(entities.id, tasks.id))
        .where(eq(entities.title, title))
        .pipe(Effect.orDie)
      return rows.length
    }),
  )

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
          embeddingModel: "embed-test",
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

  const project = await runAs(
    database,
    owner.actor,
  )(createProject.execute({ key: "AIA", name: "Assistant", visibility: "restricted" }))
  projectId = project.id as ProjectId
  boardId = (await runAs(database, owner.actor)(defaultBoardId(projectId)))!
  await runAs(
    database,
    owner.actor,
  )(
    grantProjectAccess.execute({
      projectId,
      principalType: "user",
      principalId: member.userId,
      role: "editor",
    }),
  )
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
      return column!.id
    }),
  )
})

afterAll(async () => {
  await database?.drop()
})

const setEnabled = (enabled: boolean) =>
  runAs(
    database,
    owner.actor,
  )(
    Effect.gen(function* () {
      const db = yield* Db
      yield* db.update(aiSettings).set({ enabled }).where(eq(aiSettings.id, 1)).pipe(Effect.orDie)
    }),
  )

describe("assistant writes", () => {
  test("a write is a proposal; nothing is created until approval", async () => {
    const calls = { count: 0 }
    const conversation = await newConversation(member.actor)
    const events = await collect(
      member.actor,
      modelsWith(
        [callTool("create_task", { columnId, title: "Approval gate task" }), sayText("Queued.")],
        calls,
      ),
      conversation.id,
      "create a task Approval gate task",
    )
    const proposal = events.find((event) => event._tag === "ai.chat.proposal")
    expect(proposal).toBeDefined()
    expect(await countTasks("Approval gate task")).toBe(0)
    expect(calls.count).toBe(2)
  })

  test("approval after access loss fails and writes nothing", async () => {
    const conversation = await newConversation(member.actor)
    const events = await collect(
      member.actor,
      modelsWith([callTool("create_task", { columnId, title: "Revoked task" }), sayText("ok")]),
      conversation.id,
      "create a task Revoked task",
    )
    const proposal = events.find((event) => event._tag === "ai.chat.proposal")
    if (proposal === undefined || proposal._tag !== "ai.chat.proposal")
      throw new Error("no proposal")

    await runAs(
      database,
      owner.actor,
    )(revokeProjectAccess.execute({ projectId, principalType: "user", principalId: member.userId }))

    const outcome = await runAsActor(
      member.actor,
      modelsWith([sayText("")]),
      approveProposal.execute({ proposalId: proposal.proposalId }).pipe(Effect.result),
    )
    expect(outcome._tag).toBe("Failure")
    expect(await countTasks("Revoked task")).toBe(0)

    await runAs(
      database,
      owner.actor,
    )(
      grantProjectAccess.execute({
        projectId,
        principalType: "user",
        principalId: member.userId,
        role: "editor",
      }),
    )
  })

  test("approval after AI is turned off fails and writes nothing", async () => {
    const conversation = await newConversation(member.actor)
    const events = await collect(
      member.actor,
      modelsWith([callTool("create_task", { columnId, title: "Gated task" }), sayText("ok")]),
      conversation.id,
      "create a task Gated task",
    )
    const proposal = events.find((event) => event._tag === "ai.chat.proposal")
    if (proposal === undefined || proposal._tag !== "ai.chat.proposal")
      throw new Error("no proposal")
    await setEnabled(false)
    try {
      const outcome = await runAsActor(
        member.actor,
        modelsWith([sayText("")]),
        approveProposal.execute({ proposalId: proposal.proposalId }).pipe(Effect.result),
      )
      expect(outcome).toMatchObject({ _tag: "Failure", failure: { _tag: "AiUnavailable" } })
      expect(await countTasks("Gated task")).toBe(0)
    } finally {
      await setEnabled(true)
    }
  })

  test("approved write creates the task and the trail shows actor ai on behalf of the user", async () => {
    const conversation = await newConversation(member.actor)
    const events = await collect(
      member.actor,
      modelsWith([callTool("create_task", { columnId, title: "Approved task" }), sayText("Done.")]),
      conversation.id,
      "create a task Approved task",
    )
    const proposal = events.find((event) => event._tag === "ai.chat.proposal")
    if (proposal === undefined || proposal._tag !== "ai.chat.proposal")
      throw new Error("no proposal")

    await runAsActor(
      member.actor,
      modelsWith([sayText("")]),
      approveProposal.execute({ proposalId: proposal.proposalId }),
    )
    expect(await countTasks("Approved task")).toBe(1)

    const trail = await runAs(
      database,
      owner.actor,
    )(
      Effect.gen(function* () {
        const db = yield* Db
        return yield* db
          .select()
          .from(trailEvents)
          .where(and(eq(trailEvents.actorType, "ai"), eq(trailEvents.onBehalfOf, member.userId)))
          .pipe(Effect.orDie)
      }),
    )
    expect(trail.length).toBeGreaterThan(0)
  })

  test("reject leaves nothing behind", async () => {
    const conversation = await newConversation(member.actor)
    const events = await collect(
      member.actor,
      modelsWith([callTool("create_task", { columnId, title: "Rejected task" }), sayText("ok")]),
      conversation.id,
      "create a task Rejected task",
    )
    const proposal = events.find((event) => event._tag === "ai.chat.proposal")
    if (proposal === undefined || proposal._tag !== "ai.chat.proposal")
      throw new Error("no proposal")
    await runAsActor(
      member.actor,
      modelsWith([sayText("")]),
      rejectProposal.execute({ proposalId: proposal.proposalId }),
    )
    expect(await countTasks("Rejected task")).toBe(0)
  })
})

/** A pending `create_task` proposal of the member's. */
const proposeTask = async (title: string) => {
  const conversation = await newConversation(member.actor)
  const events = await collect(
    member.actor,
    modelsWith([callTool("create_task", { columnId, title }), sayText("ok")]),
    conversation.id,
    `create a task ${title}`,
  )
  const proposal = events.find((event) => event._tag === "ai.chat.proposal")
  if (proposal === undefined || proposal._tag !== "ai.chat.proposal") throw new Error("no proposal")
  return proposal.proposalId
}

const decide = (command: typeof approveProposal | typeof rejectProposal, proposalId: string) =>
  runAsActor(
    member.actor,
    modelsWith([sayText("")]),
    command.execute({ proposalId }).pipe(Effect.result),
  )

/**
 * Holds the project row lock that creating a task takes, runs `body` while the approvals queue
 * behind it, then releases it.
 */
const holdingProject = async <A>(body: () => Promise<A>) => {
  const holder = await database.superuser.reserve()
  try {
    await holder`begin`
    await holder`select id from projects where id = ${projectId} for update`
    const result = await body()
    await holder`commit`
    return result
  } finally {
    holder.release()
  }
}

/**
 * Polls Postgres until `count` sessions wait on a lock (or `settled` turns true). The approvals
 * run on other connections and expose no signal of their own, so the test watches the database.
 */
const untilWaiting = async (count: number, settled: () => boolean = () => false) => {
  for (let attempt = 0; attempt < 500 && !settled(); attempt++) {
    const [waiting] = await database.superuser`
      select count(*)::int as n from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'`
    if (waiting.n >= count) return true
    await Bun.sleep(10)
  }
  return false
}

describe("concurrent decisions", () => {
  test("two concurrent approvals run the command once; the other gets Conflict", async () => {
    const proposalId = await proposeTask("Double approve task")

    const outcomes = await holdingProject(async () => {
      const first = decide(approveProposal, proposalId)
      const second = decide(approveProposal, proposalId)
      expect(await untilWaiting(2)).toBe(true)
      return [first, second] as const
    }).then((pending) => Promise.all(pending))

    const tags = outcomes.map((outcome) =>
      outcome._tag === "Success" ? "Success" : outcome.failure._tag,
    )
    expect(tags.toSorted()).toEqual(["Conflict", "Success"])
    expect(await countTasks("Double approve task")).toBe(1)
    const approvals = await database.superuser`
      select id from trail_events
      where action = 'ai.proposal_approved' and meta->'details'->>'aiProposalId' = ${proposalId}`
    expect(approvals).toHaveLength(1)
  })

  test("a rejection racing an approval waits for it and gets Conflict", async () => {
    const proposalId = await proposeTask("Approve or reject task")

    const [approved, rejected] = await holdingProject(async () => {
      const approve = decide(approveProposal, proposalId)
      expect(await untilWaiting(1)).toBe(true)
      let rejectSettled = false
      const reject = decide(rejectProposal, proposalId).finally(() => {
        rejectSettled = true
      })
      await untilWaiting(2, () => rejectSettled)
      return [approve, reject] as const
    }).then((pending) => Promise.all(pending))

    expect(approved._tag).toBe("Success")
    expect(rejected._tag === "Failure" ? rejected.failure._tag : "Success").toBe("Conflict")
    expect(await countTasks("Approve or reject task")).toBe(1)
    const [row] = await database.superuser`select status from ai_proposals where id = ${proposalId}`
    expect(row.status).toBe("approved")
  })
})

describe("auto-approve", () => {
  test("only auto-approvable tools may be enabled", async () => {
    const rejected = await runAsActor(
      member.actor,
      modelsWith([sayText("")]),
      updatePreferences.execute({ autoApproveTools: ["create_task"] }).pipe(Effect.result),
    )
    expect(rejected._tag).toBe("Failure")
  })

  test("an enabled low-risk tool runs without a proposal", async () => {
    await runAsActor(
      member.actor,
      modelsWith([sayText("")]),
      updatePreferences.execute({ autoApproveTools: ["link_entities"] }),
    )
    const first = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId, title: "Link source" }))
    const second = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId, title: "Link target" }))
    const conversation = await newConversation(member.actor)
    const events = await collect(
      member.actor,
      modelsWith([
        callTool("link_entities", { taskId: first.id, targetId: second.id, kind: "relates" }),
        sayText("Linked."),
      ]),
      conversation.id,
      "link them",
    )
    expect(events.some((event) => event._tag === "ai.chat.proposal")).toBe(false)
    await runAsActor(
      member.actor,
      modelsWith([sayText("")]),
      updatePreferences.execute({ autoApproveTools: [] }),
    )
  })
})

const setBudget = (budget: number | null) =>
  runAs(
    database,
    owner.actor,
  )(
    Effect.gen(function* () {
      const db = yield* Db
      yield* db
        .update(aiSettings)
        .set({ monthlyTokenBudget: budget })
        .where(eq(aiSettings.id, 1))
        .pipe(Effect.orDie)
    }),
  )

const tokensOf = (userId: string) =>
  runAs(
    database,
    owner.actor,
  )(
    Effect.gen(function* () {
      const db = yield* Db
      const rows = yield* db
        .select({ input: aiUsage.inputTokens, output: aiUsage.outputTokens })
        .from(aiUsage)
        .where(eq(aiUsage.userId, userId))
        .pipe(Effect.orDie)
      return rows.reduce((total, row) => total + row.input + row.output, 0)
    }),
  )

/** Waits `delayMs`, then streams a full reply; with `hang`, a partial reply that never ends. */
const slowModels = (calls: { count: number }, delayMs: number, hang: boolean): AiModelsShape => ({
  language: () =>
    Layer.effect(
      LanguageModel.LanguageModel,
      LanguageModel.make({
        generateText: () => Effect.die("not used"),
        streamText: () =>
          Stream.suspend(() => {
            calls.count++
            const parts = Stream.fromIterable(
              hang ? sayText("partial answer").slice(0, 2) : sayText("done", 50, 50),
            )
            return Stream.fromEffect(Effect.sleep(delayMs)).pipe(
              Stream.flatMap(() => parts),
              Stream.concat(hang ? Stream.never : Stream.empty),
            )
          }),
      }),
    ),
  embedding: () => fakeEmbeddingModel({ dimensions: DIMS }),
})

describe("budget and interruption", () => {
  test("the budget stops the loop with a clear error and no further model call", async () => {
    await runAs(
      database,
      owner.actor,
    )(
      Effect.gen(function* () {
        const db = yield* Db
        yield* db
          .update(aiSettings)
          .set({ monthlyTokenBudget: 5 })
          .where(eq(aiSettings.id, 1))
          .pipe(Effect.orDie)
      }),
    )
    const first = await newConversation(member.actor)
    await collect(member.actor, modelsWith([sayText("hi", 10, 10)]), first.id, "hello")
    const calls = { count: 0 }
    const second = await newConversation(member.actor)
    const events = await collect(
      member.actor,
      modelsWith([sayText("never")], calls),
      second.id,
      "again",
    )
    const error = events.find((event) => event._tag === "ai.chat.error")
    expect(error).toBeDefined()
    expect(calls.count).toBe(0)
    await runAs(
      database,
      owner.actor,
    )(
      Effect.gen(function* () {
        const db = yield* Db
        yield* db
          .update(aiSettings)
          .set({ monthlyTokenBudget: null })
          .where(eq(aiSettings.id, 1))
          .pipe(Effect.orDie)
        yield* db
          .delete(aiUsage)
          .where(eq(aiUsage.providerId, providerId as never))
          .pipe(Effect.orDie)
      }),
    )
  })

  test("interrupting the stream stops further model calls", async () => {
    const calls = { count: 0 }
    const conversation = await newConversation(member.actor)
    const models = modelsWith(
      [
        callTool("search_workspace", { query: "x" }),
        callTool("search_workspace", { query: "y" }),
        sayText("end"),
      ],
      calls,
    )
    await runAsActor(
      member.actor,
      models,
      chatTurn({ conversationId: conversation.id as never, text: "search" }).pipe(
        Stream.take(1),
        Stream.runCollect,
      ),
    )
    expect(calls.count).toBeLessThanOrEqual(1)
  })

  test("a cancelled stream still counts its tokens against the budget", async () => {
    const person = await addPerson(database, owner, "Cora", "member")
    const conversation = await newConversation(person.actor)
    const events = await runAsActor(
      person.actor,
      slowModels({ count: 0 }, 0, true),
      chatTurn({ conversationId: conversation.id as never, text: "hello" }).pipe(
        Stream.filter((event) => event._tag === "ai.chat.delta"),
        Stream.take(1),
        Stream.runCollect,
      ),
    )
    expect(Array.from(events)).toHaveLength(1)
    expect(await tokensOf(person.userId)).toBeGreaterThan(0)
  })

  test("concurrent turns cannot together start past the budget", async () => {
    const person = await addPerson(database, owner, "Dina", "member")
    const conversations = await Promise.all([1, 2, 3, 4].map(() => newConversation(person.actor)))
    await setBudget(1)
    try {
      const calls = { count: 0 }
      const models = slowModels(calls, 200, false)
      await Promise.all(
        conversations.map((conversation) => collect(person.actor, models, conversation.id, "go")),
      )
      expect(calls.count).toBe(1)
    } finally {
      await setBudget(null)
    }
  })
})

describe("stored history", () => {
  test("a turn's tool calls are stored only together with their results", async () => {
    const conversation = await newConversation(member.actor)
    // The tool-result row fails to store, after the tool-call row was written.
    const failingResults = Effect.gen(function* () {
      const real = yield* AiConversationStore
      return AiConversationStore.of({
        ...real,
        insertMessage: (message) =>
          message.role === "tool" ? Effect.die("storage failed") : real.insertMessage(message),
      })
    })
    await database.runtime.runPromiseExit(
      chatTurn({ conversationId: conversation.id as never, text: "search" }).pipe(
        Stream.runCollect,
        Effect.provideServiceEffect(AiConversationStore, failingResults),
        Effect.provideService(CurrentActor, member.actor),
        Effect.provideService(
          AiModels,
          modelsWith([callTool("search_workspace", { query: "x" }), sayText("done")]),
        ),
      ),
    )
    const roles = await runAs(
      database,
      owner.actor,
    )(
      Effect.gen(function* () {
        const db = yield* Db
        const rows = yield* db
          .select({ role: aiMessages.role })
          .from(aiMessages)
          .where(eq(aiMessages.conversationId, conversation.id))
          .pipe(Effect.orDie)
        return rows.map((row) => row.role)
      }),
    )
    expect(roles).toEqual(["user"])
  })

  test("a tool result about an item the person lost access to is redacted when read back", async () => {
    const task = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId, title: "Quarterly secret numbers" }))
    const conversation = await newConversation(member.actor)
    await collect(
      member.actor,
      modelsWith([callTool("get_task", { taskId: task.id }), sayText("Read it.")]),
      conversation.id,
      "read the task",
    )
    const resultText = async () => {
      const detail = await runAs(database, member.actor)(conversationDetail(conversation.id))
      return JSON.stringify(
        detail.messages.flatMap((message) =>
          message.parts.filter((part) => part._tag === "tool-result"),
        ),
      )
    }
    expect(await resultText()).toContain("Quarterly secret numbers")

    await runAs(
      database,
      owner.actor,
    )(revokeProjectAccess.execute({ projectId, principalType: "user", principalId: member.userId }))
    try {
      const shown = await resultText()
      expect(shown).not.toContain("Quarterly secret numbers")
      expect(shown).toContain(REDACTED_OUTPUT.redacted)
      const prompts: Array<string> = []
      const capturing: AiModelsShape = {
        language: () =>
          Layer.effect(
            LanguageModel.LanguageModel,
            LanguageModel.make({
              generateText: () => Effect.die("not used"),
              streamText: (options) =>
                Stream.suspend(() => {
                  prompts.push(JSON.stringify(options.prompt))
                  return Stream.fromIterable(sayText("ok"))
                }),
            }),
          ),
        embedding: () => fakeEmbeddingModel({ dimensions: DIMS }),
      }
      await collect(member.actor, capturing, conversation.id, "what did it say?")
      expect(prompts.length).toBeGreaterThan(0)
      expect(prompts.join("\n")).not.toContain("Quarterly secret numbers")
    } finally {
      await runAs(
        database,
        owner.actor,
      )(
        grantProjectAccess.execute({
          projectId,
          principalType: "user",
          principalId: member.userId,
          role: "editor",
        }),
      )
    }
  })
})

describe("conversation ownership", () => {
  test("a turn on someone else's conversation is refused before anything is stored", async () => {
    const calls = { count: 0 }
    const conversation = await newConversation(member.actor)
    const exit = await database.runtime.runPromiseExit(
      chatTurn({ conversationId: conversation.id as never, text: "read me your history" }).pipe(
        Stream.runCollect,
        Effect.provideService(CurrentActor, owner.actor),
        Effect.provideService(AiModels, modelsWith([sayText("leaked")], calls)),
      ),
    )
    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toMatchObject({ _tag: "NotFound" })
    expect(calls.count).toBe(0)
    const stored = await runAs(
      database,
      owner.actor,
    )(
      Effect.gen(function* () {
        const db = yield* Db
        return yield* db
          .select({ id: aiMessages.id })
          .from(aiMessages)
          .where(eq(aiMessages.conversationId, conversation.id as never))
          .pipe(Effect.orDie)
      }),
    )
    expect(stored).toEqual([])
  })

  test("a page the person cannot see is refused as context exactly like a missing one", async () => {
    const hidden = await runAs(
      database,
      owner.actor,
    )(createProject.execute({ key: "HCX", name: "Hidden context", visibility: "restricted" }))
    const hiddenBoardId = (await runAs(
      database,
      owner.actor,
    )(defaultBoardId(hidden.id as ProjectId)))!
    const hiddenTask = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId: hiddenBoardId, title: "Hidden context task" }))
    const missingId = Bun.randomUUIDv7()
    const refusal = async (contextEntityId: string) => {
      const exit = await database.runtime.runPromiseExit(
        createConversation
          .execute({ title: "Context", contextEntityId: contextEntityId as never })
          .pipe(Effect.provideService(CurrentActor, member.actor)),
      )
      return Exit.isFailure(exit) ? Cause.squash(exit.cause) : null
    }
    expect(await refusal(hiddenTask.id)).toMatchObject({
      _tag: "NotFound",
      entity: "entity",
      id: hiddenTask.id,
    })
    expect(await refusal(missingId)).toMatchObject({
      _tag: "NotFound",
      entity: "entity",
      id: missingId,
    })
    const visibleTask = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId, title: "Visible context task" }))
    const created = await runAs(
      database,
      member.actor,
    )(createConversation.execute({ title: "Context", contextEntityId: visibleTask.id as never }))
    expect(created.contextEntityId).toBe(visibleTask.id)
  })
})
