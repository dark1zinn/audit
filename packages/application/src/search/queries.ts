/**
 * Search reads. Visibility is applied by the `SearchReads` adapter so restricted items, deleted
 * items and private channel messages never reach ranking, snippets or counts. Snippets are built
 * by the database on the limited hit set only; the HTML escaping happens here, so the client only
 * ever receives `<mark>` as markup.
 */
import { actorUserId, CurrentActor } from "@audit/domain/actor"
import type { EntityId, ProjectId } from "@audit/domain/ids"
import { QuickQuery, SearchHit, SearchQuery, SearchResults } from "@audit/domain/search/schema"
import { Effect, Schema } from "effect"
import * as Command from "../command.ts"
import { rrf } from "../ai/chunk.ts"
import { semanticEntityIds } from "../ai/retrieval.ts"
import {
  type SearchFilter,
  type SearchHitRow,
  type SearchKeyset,
  type SearchMatch,
  SearchReads,
  type SearchWindowRow,
  SNIPPET_MARK_END,
  SNIPPET_MARK_START,
} from "./ports.ts"

const QUICK_LIMIT = 20
const RECENT_LIMIT = 10

const escapeHtml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")

/** Escapes everything, then turns the private start/stop markers into `<mark>`. */
const highlight = (snippet: string) =>
  escapeHtml(snippet)
    .replaceAll(SNIPPET_MARK_START, "<mark>")
    .replaceAll(SNIPPET_MARK_END, "</mark>")

const toHit = (row: SearchHitRow): SearchHit => ({
  entityId: row.id as EntityId,
  type: row.type,
  title: row.title,
  snippet: highlight(row.snippet ?? ""),
  url: row.url,
  projectId: row.projectId as ProjectId | null,
  updatedAt: new Date(row.updatedAt),
})

interface CursorState {
  readonly mode: "fts" | "trgm" | "fused"
  readonly keyset: SearchKeyset | null
  readonly offset: number
}

/** Lexical candidates fed into the fused ranking. */
const FUSED_POOL = 200

const encodeCursor = (mode: "fts" | "trgm", keyset: SearchKeyset) =>
  Buffer.from(JSON.stringify({ mode, ...keyset })).toString("base64url")

/** Fused pages are addressed by offset: the merged order is recomputed on each page. */
const encodeFusedCursor = (offset: number) =>
  Buffer.from(JSON.stringify({ mode: "fused", offset })).toString("base64url")

const decodeCursor = (cursor: string | undefined): CursorState => {
  const start: CursorState = { mode: "fts", keyset: null, offset: 0 }
  if (cursor === undefined) return start
  try {
    const raw = JSON.parse(Buffer.from(cursor, "base64url").toString()) as Record<string, unknown>
    if (raw.mode === "fused" && typeof raw.offset === "number")
      return { mode: "fused", keyset: null, offset: raw.offset }
    const { rank, updated, id } = raw
    if (typeof rank !== "string" || typeof updated !== "string" || typeof id !== "string")
      return start
    return {
      mode: raw.mode === "trgm" ? "trgm" : "fts",
      keyset: { rank, updated, id },
      offset: 0,
    }
  } catch {
    return start
  }
}

/** Candidate windows start at 200 rows and double, capped, until the page fills or runs out. */
const WINDOW_START = 200
const WINDOW_MAX = 3200

/** Full-text search with filters. Title hits rank above body hits through the tsvector weights. */
const searchEntities = (query: SearchQuery) =>
  Effect.gen(function* () {
    const reads = yield* SearchReads
    const actor = yield* CurrentActor
    const q = (query.q ?? "").trim()
    const limit = query.limit ?? 20
    const cursor = decodeCursor(query.cursor)

    // Visibility is applied per window (see `collect`), never to the whole match set.
    const userId = actorUserId(actor)
    const filter: SearchFilter = {
      ...(query.types === undefined
        ? {}
        : {
            types: query.types
              .split(",")
              .map((t) => t.trim())
              .filter((t) => t !== ""),
          }),
      ...(query.projectId === undefined ? {} : { projectId: query.projectId }),
      ...(query.authorId === undefined ? {} : { authorId: query.authorId }),
      ...(query.updatedFrom === undefined ? {} : { updatedFrom: query.updatedFrom }),
      ...(query.updatedTo === undefined ? {} : { updatedTo: query.updatedTo }),
      ...(query.mentionsMe === "true" && userId !== null ? { mentionsUserId: userId } : {}),
    }

    /** Walks windows until `need` visible rows are found or candidates run out. */
    const collect = (match: SearchMatch, start: SearchKeyset | null, need: number) =>
      Effect.gen(function* () {
        const visibleRows: SearchWindowRow[] = []
        let keyset = start
        let size = WINDOW_START
        for (;;) {
          const window = yield* reads.listWindow(actor, { filter, match, q, after: keyset, size })
          for (const row of window) {
            if (!row.visible) continue
            visibleRows.push(row)
            if (visibleRows.length >= need) return visibleRows
          }
          const last = window.at(-1)
          if (window.length < size || last === undefined) return visibleRows
          keyset = { rank: last.rankText, updated: last.updatedText, id: last.id }
          size = Math.min(size * 2, WINDOW_MAX)
        }
      })

    const need = limit + 1

    /** Hits for `ids`, in the order given; ids that no longer resolve are dropped. */
    const hydrate = (ids: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const rows = yield* reads.listHits(ids, q)
        const byId = new Map(rows.map((row) => [row.id, row]))
        return ids.flatMap((id) => {
          const hit = byId.get(id)
          return hit === undefined ? [] : [toHit(hit)]
        })
      })

    let semanticIds: ReadonlyArray<string> = []
    if (q !== "" && cursor.mode !== "trgm") semanticIds = yield* semanticEntityIds(q, {})

    if (q !== "" && (cursor.mode === "fused" || semanticIds.length > 0)) {
      // Lexical and semantic rankings fused by reciprocal rank; the page is cut from the fused list.
      const lexical = yield* collect("fts", null, FUSED_POOL)
      const fused = rrf([lexical.map((row) => row.id), [...semanticIds]]).map((item) => item.key)
      const passing = new Set(yield* reads.listVisibleIds(actor, filter, fused))
      const ordered = fused.filter((id) => passing.has(id))
      const start = cursor.offset
      return {
        hits: yield* hydrate(ordered.slice(start, start + limit)),
        nextCursor: ordered.length > start + limit ? encodeFusedCursor(start + limit) : null,
      } satisfies SearchResults
    }

    let mode: "fts" | "trgm" = cursor.mode === "trgm" ? "trgm" : "fts"
    let visibleRows: ReadonlyArray<SearchWindowRow>
    if (q === "") {
      visibleRows = yield* collect("all", cursor.keyset, need)
    } else if (mode === "fts") {
      visibleRows = yield* collect("fts", cursor.keyset, need)
      if (visibleRows.length === 0 && cursor.keyset === null) {
        mode = "trgm"
        visibleRows = yield* collect("trgm", null, need)
      }
    } else {
      visibleRows = yield* collect("trgm", cursor.keyset, need)
    }

    const pageRows = visibleRows.slice(0, limit)
    const hits = yield* hydrate(pageRows.map((row) => row.id))
    const last = visibleRows[limit - 1]
    return {
      hits,
      nextCursor:
        visibleRows.length > limit && last !== undefined
          ? encodeCursor(mode, { rank: last.rankText, updated: last.updatedText, id: last.id })
          : null,
    } satisfies SearchResults
  })

/** Palette results. Empty query lists recent items; otherwise task keys first, then titles. */
const quickFind = (query: QuickQuery) =>
  Effect.gen(function* () {
    const reads = yield* SearchReads
    const actor = yield* CurrentActor
    const userId = actorUserId(actor)
    const q = (query.q ?? "").trim()

    if (q === "") {
      if (userId === null) return [] as ReadonlyArray<SearchHit>
      const rows = yield* reads.listRecentHits(actor, userId, RECENT_LIMIT)
      return rows.map(toHit)
    }

    const keyRows = yield* reads.listTaskKeyHits(actor, q, QUICK_LIMIT)
    const titleRows = yield* reads.listTitleHits(actor, q, QUICK_LIMIT)

    const seen = new Set<string>()
    const hits: SearchHit[] = []
    for (const row of [...keyRows, ...titleRows]) {
      if (seen.has(row.id) || hits.length >= QUICK_LIMIT) continue
      seen.add(row.id)
      hits.push(toHit(row))
    }
    return hits
  })

/** Full-text search across every entity the caller can see, with highlighted snippets. */
export const search = Command.make("search.query", {
  input: SearchQuery,
  output: SearchResults,
  authorize: () => Effect.void,
  run: searchEntities,
})

/** Palette results: recent items for an empty query, otherwise key and title matches. */
export const quick = Command.make("search.quick", {
  input: QuickQuery,
  output: Schema.Array(SearchHit),
  authorize: () => Effect.void,
  run: quickFind,
})
