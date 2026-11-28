/**
 * Weekly AI digest. A project opts in; each week the model summarizes the tasks that changed in
 * that project and posts the summary to its public channel. The post is attributed to the person
 * who turned the digest on, and marked as generated so readers can tell it apart.
 */
import type { EntityId, MessageId, ProjectId } from "@audit/domain/ids"
import { defineJob } from "../shared/jobs.ts"
import { Effect, Schema } from "effect"
import { Authz } from "../authz.ts"
import * as Command from "../command.ts"
import { currentUser } from "../current-user.ts"
import { createEntity } from "../entities.ts"
import { emit, record } from "../trail.ts"
import { generateStructured } from "./generate.ts"
import { newId } from "../shared/ids.ts"
import { AiUpkeepStore } from "./ports.ts"
import { visibleToEveryone } from "./audience.ts"

export const aiDigestJob = defineJob("ai.digest", Schema.Struct({}))

/** Mondays at 09:00 UTC. */
export const AI_DIGEST_CRON = "0 9 * * 1"

/** Tasks changed within this window are summarized. */
const DIGEST_WINDOW_DAYS = 7

const MAX_ITEMS = 40

const Digest = Schema.Struct({ summary: Schema.String })

/** Turns the AI digest on or off for a project. Turning it on records who is the author. */
export const setAiDigest = Command.make("project.ai_digest.set", {
  input: Schema.Struct({ projectId: Schema.String, enabled: Schema.Boolean }),
  output: Schema.Void,
  authorize: (input) =>
    Effect.gen(function* () {
      const authz = yield* Authz
      yield* authz.requireOn("project.settings", input.projectId as ProjectId)
    }),
  run: ({ projectId, enabled }) =>
    Effect.gen(function* () {
      const userId = yield* currentUser("project.ai_digest.set")
      const store = yield* AiUpkeepStore
      yield* store.setProjectDigest(projectId as ProjectId, enabled, enabled ? userId : null)
      yield* record({
        action: enabled ? "project.ai_digest_enabled" : "project.ai_digest_disabled",
        entityId: projectId as ProjectId,
        entityType: "project",
        projectId: projectId as ProjectId,
      })
    }),
})

/**
 * Writes one generated digest into the project's channel, in one short transaction. Skips when the
 * digest was turned off, changed author or lost its channel while the model ran.
 */
const writeDigest = Command.make("ai.digest.post", {
  input: Schema.Struct({
    projectId: Schema.String,
    channelId: Schema.String,
    authorId: Schema.String,
    summary: Schema.String,
  }),
  output: Schema.Void,
  authorize: () => Effect.void,
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* AiUpkeepStore
      const project = yield* store.findDigestProject(input.projectId as ProjectId)
      if (project === undefined || !project.aiDigest || project.enabledBy !== input.authorId) return
      const channelId = yield* store.findDigestChannel(project.id)
      if (channelId !== input.channelId) return
      const enabledBy = project.enabledBy
      const messageId = yield* newId<MessageId>()
      const bodyText = input.summary
      yield* createEntity({
        id: messageId as EntityId,
        type: "message",
        title: "",
        searchText: bodyText,
        parentId: channelId,
        projectId: project.id,
      })
      yield* store.insertDigestMessage({
        id: messageId,
        channelId,
        authorId: enabledBy,
        body: {
          type: "doc",
          content: [{ type: "paragraph", content: [{ type: "text", text: bodyText }] }],
        },
        bodyText,
      })
      yield* emit({
        _tag: "MessageChanged",
        entityId: messageId as EntityId,
        projectId: project.id,
        actorId: enabledBy,
        version: 1,
        channelId,
        messageId,
        kind: "created",
      })
    }),
})

/**
 * Posts one project's digest. Runs as the system actor from the weekly job. The model is called
 * outside any transaction; only the post is written in one.
 */
export const postDigest = (projectId: ProjectId) =>
  Effect.gen(function* () {
    const store = yield* AiUpkeepStore
    const project = yield* store.findDigestProject(projectId)
    if (project === undefined || !project.aiDigest || project.enabledBy === null) return
    const enabledBy = project.enabledBy
    const authz = yield* Authz
    if ((yield* authz.workspaceRole(enabledBy)) === null) return
    const channelId = yield* store.findDigestChannel(project.id)
    if (channelId === undefined) return
    const since = new Date(Date.now() - DIGEST_WINDOW_DAYS * 24 * 60 * 60 * 1000)
    // Tasks the author can see, with nothing restricted between them and the project, and that
    // every reader of the channel can see: guests and others added to the channel may lack
    // access to the project's tasks.
    const candidates = yield* store.listDigestTasks(enabledBy, project.id, since, MAX_ITEMS)
    if (candidates.length === 0) return
    const readers = yield* store.listReaders(channelId)
    const allowed = yield* visibleToEveryone(
      readers,
      candidates.map((task) => task.id),
    )
    const changed = candidates.filter((task) => allowed.has(task.id))
    if (changed.length === 0) return
    const prompt = [
      "Summarize this project's activity for the week in at most six short bullet points.",
      "Use only the items below. Do not invent work.",
      "",
      ...changed.map((task) => `- ${task.title}`),
    ].join("\n")
    const digest = yield* generateStructured(enabledBy, "summaries", prompt, Digest).pipe(
      Effect.catch((error) => Effect.logInfo("ai digest skipped", error).pipe(Effect.as(null))),
    )
    if (digest === null) return
    const summary = digest.summary.trim()
    if (summary === "") return
    yield* writeDigest.execute({ projectId: project.id, channelId, authorId: enabledBy, summary })
  })

/** Weekly run: posts a digest for every project that opted in, each on its own. */
export const runAiDigests = Effect.gen(function* () {
  const store = yield* AiUpkeepStore
  const projectIds = yield* store.listDigestProjectIds
  for (const projectId of projectIds) {
    yield* postDigest(projectId as ProjectId).pipe(
      Effect.catchCause((cause) => Effect.logWarning("ai digest failed", cause)),
    )
  }
})
