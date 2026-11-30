/**
 * Retrieval over embedded chunks. Full-text and vector candidates are both filtered by the
 * actor's visibility before ranking, so nothing the actor cannot see reaches the ranking or the
 * output. The two lists are fused with reciprocal rank fusion. Without a usable embedding model
 * (AI off, `semantic_search` off, or the provider failing) the result is full-text only.
 */
import type { RetrievalScope, RetrievedChunk } from "@audit/domain/ai/retrieval"
import { CurrentActor } from "@audit/domain/actor"
import type { EntityId, ProjectId } from "@audit/domain/ids"
import { Effect } from "effect"
import { rrf } from "./chunk.ts"
import { jsonToMarkdown } from "@audit/editor/markdown"
import { currentEmbeddingModel, embedTexts } from "./embeddings.ts"
import type { Secrets } from "../shared/secrets.ts"
import type { AiModels } from "./models.ts"
import {
  type AiConfigStore,
  AiReads,
  type AiUsageStore,
  type ChunkCandidate,
  type ChunkFilter,
} from "./ports.ts"
import { INDEXABLE_TYPES } from "./sources.ts"

const DEFAULT_LIMIT = 10
const MAX_LIMIT = 12
/** Candidates kept from each ranking before fusion. */
const POOL = 50

export interface RetrieveOptions {
  readonly limit?: number
}

interface Ranked {
  readonly row: ChunkCandidate
  readonly score: number
}

/** Same link shape the search hits use. */
const urlFor = (row: ChunkCandidate): string => {
  if (row.type === "task" && row.project_key !== null)
    return `/p/${row.project_key}/t/${row.task_number ?? ""}`
  if (row.type === "doc")
    return row.project_key !== null
      ? `/p/${row.project_key}/docs/${row.entity_id}`
      : `/docs/${row.entity_id}`
  if (row.type === "message" && row.channel_id !== null) return `/c/${row.channel_id}`
  if (row.type === "event") return "/calendar"
  return "/"
}

const keyOf = (row: ChunkCandidate) => `${row.entity_id}:${row.chunk}`

/**
 * The wikilink an answer cites the chunk with: `[[Doc#Heading]]` (or `[[ENG-142]]` for a task) in
 * lossless form, so the comment carries the target and heading ids the reply resolves exactly,
 * after checking them again for the person. Null for messages and events.
 */
const citeOf = (row: ChunkCandidate): string | null => {
  if (row.type !== "doc" && row.type !== "task") return null
  const key =
    row.type === "task" && row.project_key !== null && row.task_number !== null
      ? `${row.project_key}-${row.task_number}`
      : null
  const heading = row.type === "doc" ? row.heading : null
  const link = {
    type: "wikilink",
    attrs: {
      targetType: row.type,
      targetId: row.entity_id,
      anchor: row.type === "doc" ? (row.anchor ?? heading) : null,
      alias: null,
      title: key ?? row.title,
    },
  }
  return jsonToMarkdown(
    { type: "doc", content: [{ type: "paragraph", content: [link] }] },
    { mode: "lossless", resolveAnchor: () => heading },
  ).trim()
}

/**
 * Visible candidates ranked best first. Fused with RRF when vectors are usable, otherwise the
 * full-text order. Never fails on the semantic side: a provider error falls back to full text.
 */
const candidates = (query: string, scope: RetrievalScope) =>
  Effect.gen(function* () {
    const reads = yield* AiReads
    const actor = yield* CurrentActor
    const filter: ChunkFilter = { indexableTypes: INDEXABLE_TYPES, ...scope }
    const fts = yield* reads.fullTextChunks(actor, query, filter, POOL)
    const ftsOnly = (): ReadonlyArray<Ranked> =>
      fts.map((row, index) => ({ row, score: 1 / (index + 1) }))

    const model = yield* currentEmbeddingModel
    if (model === null) return ftsOnly()
    const embedded = yield* embedTexts([query]).pipe(Effect.catch(() => Effect.succeed(null)))
    if (embedded === null) return ftsOnly()
    const queryVector = embedded.vectors[0]
    if (queryVector === undefined) return ftsOnly()

    const vectorRows = yield* reads.nearestChunks(actor, queryVector, embedded.model, filter, POOL)

    const byKey = new Map<string, ChunkCandidate>()
    for (const row of [...fts, ...vectorRows]) byKey.set(keyOf(row), row)
    return rrf([fts.map(keyOf), vectorRows.map(keyOf)]).flatMap(({ key, score }) => {
      const row = byKey.get(key)
      return row === undefined ? [] : [{ row, score }]
    })
  })

/** Chunks the actor may see that best match `query`, most relevant first. */
export const retrieveContext = (
  query: string,
  scope: RetrievalScope,
  options: RetrieveOptions = {},
): Effect.Effect<
  ReadonlyArray<RetrievedChunk>,
  never,
  AiReads | AiConfigStore | AiUsageStore | CurrentActor | Secrets | AiModels
> =>
  Effect.gen(function* () {
    const trimmed = query.trim()
    if (trimmed === "") return []
    const limit = Math.min(Math.max(options.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT)
    const ranked = yield* candidates(trimmed, scope)
    return ranked.slice(0, limit).map(({ row, score }) => ({
      entityId: row.entity_id as EntityId,
      type: row.type,
      title: row.title,
      chunk: row.chunk,
      text: row.text,
      url: urlFor(row),
      anchor: row.anchor,
      heading: row.heading,
      cite: citeOf(row),
      projectId: row.project_id as ProjectId | null,
      score,
    }))
  })

/** Visible entity ids in relevance order, for merging semantic hits into search results. */
export const semanticEntityIds = (
  query: string,
  scope: RetrievalScope,
): Effect.Effect<
  ReadonlyArray<string>,
  never,
  AiReads | AiConfigStore | AiUsageStore | CurrentActor | Secrets | AiModels
> =>
  Effect.gen(function* () {
    const trimmed = query.trim()
    if (trimmed === "") return []
    const model = yield* currentEmbeddingModel
    if (model === null) return []
    const ranked = yield* candidates(trimmed, scope)
    return [...new Set(ranked.map(({ row }) => row.entity_id))]
  })
