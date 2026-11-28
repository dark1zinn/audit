/**
 * Doc upkeep. When a task, message or event that a doc links to changes, the model reads the doc
 * against the changed sources and proposes exact-text fixes as AI-tagged comments on the doc.
 * Nothing edits a doc on its own; the suggestions are comments people read, resolve or delete.
 * Jobs are debounced per doc so a burst of source edits runs one review.
 */
import type { DomainEvent } from "@audit/domain/events"
import type { CommentId, DocId, UserId } from "@audit/domain/ids"
import { defineJob, Jobs } from "../shared/jobs.ts"
import { isJsonNode, type JsonNode } from "@audit/editor/json"
import { Effect, Schema, Stream } from "effect"
import * as Command from "../command.ts"
import { createEntity } from "../entities.ts"
import { EventBus } from "../shared/event-bus.ts"
import { record } from "../trail.ts"
import { generateStructured } from "./generate.ts"
import { AiUpkeepStore } from "./ports.ts"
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

/** Replaces the first occurrence of `quote` inside one text node. Null when it is not there. */
export const replaceFirst = (
  node: JsonNode,
  quote: string,
  replacement: string,
): JsonNode | null => {
  if (typeof node.text === "string") {
    const at = node.text.indexOf(quote)
    if (at < 0) return null
    return {
      ...node,
      text: node.text.slice(0, at) + replacement + node.text.slice(at + quote.length),
    }
  }
  const children = node.content ?? []
  for (let index = 0; index < children.length; index++) {
    const child = children[index]
    if (child === undefined) continue
    const updated = replaceFirst(child, quote, replacement)
    if (updated !== null) {
      return { ...node, content: children.map((item, at) => (at === index ? updated : item)) }
    }
  }
  return null
}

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
  }),
  output: Schema.Void,
  authorize: () => Effect.void,
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* AiUpkeepStore
      const docId = input.docId as DocId
      const doc = yield* store.findDoc(docId)
      if (doc === undefined) return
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
        },
      })
      yield* record({
        action: "doc.ai_suggested",
        entityId: docId,
        entityType: "doc",
        projectId: doc.projectId,
        details: { commentId: id },
      })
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

/**
 * Reviews one doc. Runs as the system actor from the upkeep job; does nothing when AI is off for
 * the review, the doc has no author to attribute suggestions to, or no linked sources remain. The
 * model is called outside any transaction; each suggestion is then written in its own command.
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
    for (const finding of usable) {
      yield* createSuggestion.execute({ docId, authorId, ...finding })
    }
  })
