/**
 * Doc upkeep. When a task, message or event that a doc links to changes, the model reads the doc
 * against the changed sources and proposes exact-text fixes as AI-tagged comments on the doc.
 * Each fix whose quote sits in a block with an id is also proposed to the doc's author as an edit
 * of that block, applied only on approval and only while the block is unchanged.
 * Jobs are debounced per doc so a burst of source edits runs one review.
 */
import { type Actor, CurrentActor } from "@audit/domain/actor"
import type { DomainEvent } from "@audit/domain/events"
import { CommentId, type DocId, type UserId } from "@audit/domain/ids"
import { defineJob, Jobs } from "../shared/jobs.ts"
import { isJsonNode, type JsonNode } from "@audit/editor/json"
import { Effect, Schema, Stream } from "effect"
import { Authz } from "../authz.ts"
import * as Command from "../command.ts"
import { loadDoc } from "../docs/read.ts"
import { createEntity } from "../entities.ts"
import { EventBus } from "../shared/event-bus.ts"
import { record } from "../trail.ts"
import { locateQuote, replaceFirst } from "./block-edit.ts"
import { createActionConversation } from "./conversations.ts"
import { generateStructured } from "./generate.ts"
import { AiUpkeepStore } from "./ports.ts"
import { type ProposalDraft, proposeChange } from "./proposals.ts"
import { upkeepEditRequest } from "./tool-commands.ts"
import { visibleToEveryone } from "./audience.ts"

/** Quiet period before a doc is reviewed after a linked source changed. */
export const DOC_UPKEEP_DEBOUNCE_SECONDS = 60

/** Most suggestions one review may propose. */
const MAX_FINDINGS = 5

/** Characters of doc and source text sent to the model. */
const PROMPT_LIMIT = 20000

export const docUpkeepJob = defineJob("ai.doc-upkeep", Schema.Struct({ docId: Schema.String }))

const Finding = Schema.Struct({
  quote: Schema.String,
  replacement: Schema.String,
  reason: Schema.String,
})

const Findings = Schema.Struct({ findings: Schema.Array(Finding) })

/** Enqueues the debounced review for every doc that links to a changed source. */
export const scheduleDocUpkeep = (event: DomainEvent) =>
  Effect.gen(function* () {
    if (
      event._tag !== "TaskChanged" &&
      event._tag !== "MessageChanged" &&
      event._tag !== "EventChanged"
    ) {
      return
    }
    const jobs = yield* Jobs
    if (event.entityId === null) return
    const store = yield* AiUpkeepStore
    for (const docId of yield* store.listDocsLinkingTo(event.entityId)) {
      yield* jobs.enqueue(
        docUpkeepJob,
        { docId },
        {
          singletonKey: `doc-upkeep:${docId}`,
          singletonSeconds: DOC_UPKEEP_DEBOUNCE_SECONDS,
          startAfter: DOC_UPKEEP_DEBOUNCE_SECONDS,
        },
      )
    }
  })

/** Forks the subscriber that schedules doc reviews. Lives as long as the scope. */
export const startDocUpkeepIndexer = Effect.gen(function* () {
  const bus = yield* EventBus
  const events = yield* bus.subscribe
  yield* events.pipe(
    Stream.runForEach((event) =>
      scheduleDocUpkeep(event).pipe(
        Effect.catchCause((cause) => Effect.logWarning("doc upkeep scheduling failed", cause)),
      ),
    ),
    Effect.forkScoped,
  )
})

/** Writes one open suggestion as an AI-tagged comment on the doc. */
const createSuggestion = Command.make("doc.upkeep.suggest", {
  input: Schema.Struct({
    docId: Schema.String,
    authorId: Schema.String,
    quote: Schema.String,
    replacement: Schema.String,
    reason: Schema.String,
    blockId: Schema.NullOr(Schema.String),
  }),
  output: Schema.NullOr(CommentId),
  authorize: () => Effect.void,
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* AiUpkeepStore
      const docId = input.docId as DocId
      const doc = yield* store.findDoc(docId)
      if (doc === undefined) return null
      const id = (yield* createEntity({
        type: "comment",
        title: "",
        searchText: input.reason,
        parentId: docId,
        projectId: doc.projectId,
      })) as CommentId
      const body = {
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: input.reason }] }],
      }
      yield* store.insertSuggestion({
        id,
        docId,
        authorId: input.authorId as UserId,
        quote: input.quote,
        body,
        bodyText: input.reason,
        ai: {
          kind: "doc_upkeep",
          status: "open",
          quote: input.quote,
          replacement: input.replacement,
          reason: input.reason,
          // The block the quote sits in; its proposed edit applies there only.
          blockId: input.blockId,
        },
      })
      yield* record({
        action: "doc.ai_suggested",
        entityId: docId,
        entityType: "doc",
        projectId: doc.projectId,
        details: { commentId: id },
      })
      return id
    }),
})

/**
 * Sources the upkeep may cite: live targets the author can see and that every reader of the doc
 * can see too, so a finding never reveals a source to someone who could not read it.
 */
const sourcesOf = (docId: DocId, authorId: UserId) =>
  Effect.gen(function* () {
    const store = yield* AiUpkeepStore
    const readers = yield* store.listReaders(docId)
    const candidates = yield* store.listLinkedSources(authorId, docId)
    if (candidates.length === 0) return []
    const allowed = yield* visibleToEveryone(
      readers,
      candidates.map((row) => row.id),
    )
    return candidates
      .filter((row) => allowed.has(row.id))
      .slice(0, 10)
      .map((row) => ({ title: row.title, searchText: row.searchText }))
  })

const buildPrompt = (
  docText: string,
  sources: ReadonlyArray<{ readonly title: string; readonly searchText: string }>,
) =>
  [
    "You review a document against the linked items it cites. Propose at most " +
      `${MAX_FINDINGS} edits where the document is now out of date with a source.`,
    "Each `quote` must be an exact, contiguous excerpt of the document text, inside one sentence.",
    "Return an empty list when nothing is out of date. Do not invent facts.",
    "",
    "<document>",
    docText.slice(0, PROMPT_LIMIT),
    "</document>",
    "",
    ...sources.map(
      (source) => `<source title="${source.title}">${source.searchText.slice(0, 2000)}</source>`,
    ),
  ].join("\n")

/** A finding with the suggestion comment it was posted as (null when the doc was gone). */
type PostedFinding = typeof Finding.Type & { readonly commentId: CommentId | null }

/**
 * Each finding whose quote sits in a block with an id becomes a pending proposal for the author,
 * pinned to that block: approving it edits exactly that paragraph, or answers `Conflict` once the
 * paragraph changed. Built as the author, and only while they can still read the doc.
 */
const proposeBlockEdits = (
  docId: DocId,
  authorId: UserId,
  content: JsonNode,
  findings: ReadonlyArray<PostedFinding>,
) =>
  Effect.gen(function* () {
    const authz = yield* Authz
    const role = yield* authz.workspaceRole(authorId)
    if (role === null) return
    const author: Actor = { _tag: "user", userId: authorId, role }
    yield* Effect.gen(function* () {
      if (!(yield* authz.can("doc.read", docId))) return
      const doc = yield* loadDoc(docId)
      const drafts: Array<ProposalDraft> = []
      for (const finding of findings) {
        const draft = yield* upkeepEditRequest({ id: docId, title: doc.title }, content, finding)
        if (draft !== null) drafts.push(draft)
      }
      if (drafts.length === 0) return
      const conversation = yield* createActionConversation.execute({
        title: `Doc upkeep: ${doc.title}`,
      })
      for (const draft of drafts) {
        yield* proposeChange.execute({
          ...draft,
          preview: { ...draft.preview, fields: [...draft.preview.fields] },
          tool: "doc_upkeep",
          autoApprovable: false,
          conversationId: conversation.id,
        })
      }
    }).pipe(Effect.provideService(CurrentActor, author))
  })

/**
 * Reviews one doc. Runs as the system actor from the upkeep job; does nothing when AI is off for
 * the review, the doc has no author to attribute suggestions to, or no linked sources remain. The
 * model is called outside any transaction; each suggestion is then written in its own command,
 * and the ones aimed at a block with an id are also proposed to the author as edits of that block.
 */
export const reviewDoc = (docId: DocId) =>
  Effect.gen(function* () {
    const store = yield* AiUpkeepStore
    const doc = yield* store.findUpkeepDoc(docId)
    if (doc === undefined || !isJsonNode(doc.content)) return
    const authorId = doc.lastEditedBy ?? doc.ownerUserId
    const content = doc.content
    if (authorId === null) return
    const sources = yield* sourcesOf(docId, authorId)
    if (sources.length === 0) return
    const generated = yield* generateStructured(
      authorId,
      "doc_upkeep",
      buildPrompt(doc.contentText, sources),
      Findings,
    ).pipe(
      Effect.catch((error) => Effect.logInfo("doc upkeep skipped", error).pipe(Effect.as(null))),
    )
    if (generated === null) return
    const openQuotes = new Set(yield* store.listOpenSuggestionQuotes(docId))
    const usable = generated.findings
      .filter((finding) => !openQuotes.has(finding.quote))
      .filter((finding) => replaceFirst(content, finding.quote, finding.replacement) !== null)
      .slice(0, MAX_FINDINGS)
    const posted: Array<PostedFinding> = []
    for (const finding of usable) {
      const blockId = locateQuote(content, finding.quote)?.blockId ?? null
      const commentId = yield* createSuggestion.execute({ docId, authorId, ...finding, blockId })
      posted.push({ ...finding, commentId })
    }
    yield* proposeBlockEdits(docId, authorId, content, posted)
  })
