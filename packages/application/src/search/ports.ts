/**
 * Search persistence: the recent-items list, the reindex sources and the ranked full-text reads.
 */
import type { Actor } from "@audit/domain/actor"
import type { EntityType } from "@audit/domain/entity"
import type { EntityId, ProjectId, UserId } from "@audit/domain/ids"
import { Context, type Effect } from "effect"

/** Private markers around matches in raw snippets; the application turns them into `<mark>`. */
export const SNIPPET_MARK_START = "\u0001"
export const SNIPPET_MARK_END = "\u0002"

/** Indexed entity types, in the order the reindex walks them. */
export const INDEX_SOURCE_KINDS = [
  "task",
  "project",
  "channel",
  "event",
  "message",
  "comment",
  "doc",
] as const
export type IndexSourceKind = (typeof INDEX_SOURCE_KINDS)[number]

/** Source columns of one indexed entity; the application builds `search_text` from them. */
export type IndexSource =
  | {
      readonly kind: "task"
      readonly id: string
      readonly key: string
      readonly number: number
      readonly description: unknown
    }
  | { readonly kind: "project"; readonly id: string; readonly key: string; readonly name: string }
  | { readonly kind: "channel"; readonly id: string; readonly name: string; readonly topic: string }
  | {
      readonly kind: "event"
      readonly id: string
      readonly description: unknown
      readonly location: string
    }
  | { readonly kind: "message"; readonly id: string; readonly bodyText: string }
  | { readonly kind: "comment"; readonly id: string; readonly bodyText: string }
  | { readonly kind: "doc"; readonly id: string; readonly contentText: string }

export interface SearchStoreShape {
  /** `entityId` when it exists, is not deleted and `viewer` can see it. */
  readonly findVisibleEntity: (
    viewer: Actor,
    entityId: EntityId,
  ) => Effect.Effect<EntityId | undefined>
  /** Marks `entityId` as opened now by `userId`. */
  readonly upsertRecentItem: (userId: UserId, entityId: EntityId) => Effect.Effect<void>
  /** Up to `limit` entities of `kind` whose id sorts after `afterId` (all when null), in id order. */
  readonly listIndexSources: (
    kind: IndexSourceKind,
    afterId: string | null,
    limit: number,
  ) => Effect.Effect<ReadonlyArray<IndexSource>>
  /** Writes `entities.search_text`; the search trigger recomputes the tsvector. */
  readonly updateSearchText: (entityId: string, searchText: string) => Effect.Effect<void>
}

export class SearchStore extends Context.Service<SearchStore, SearchStoreShape>()(
  "@audit/application/SearchStore",
) {}

/** The filters of a full-text search; every field narrows the match set. */
export interface SearchFilter {
  /** Entity types; omitted or empty matches every type. */
  readonly types?: ReadonlyArray<string>
  readonly projectId?: ProjectId
  readonly authorId?: UserId
  readonly updatedFrom?: Date
  readonly updatedTo?: Date
  /** Only entities mentioning this user. */
  readonly mentionsUserId?: UserId
  /** Only entities carrying each of these tags (itself or a tag nested under it). */
  readonly tags?: ReadonlyArray<string>
}

/** Last ranked row of the previous page, as exact text so the keyset round-trips losslessly. */
export interface SearchKeyset {
  readonly rank: string
  readonly updated: string
  readonly id: string
}

/**
 * How candidates match and rank: `all` keeps every row with rank 0, `fts` matches the tsvector
 * ranked by `ts_rank_cd`, `trgm` matches the title by trigram similarity.
 */
export type SearchMatch = "all" | "fts" | "trgm"

export interface SearchWindowRequest {
  readonly filter: SearchFilter
  readonly match: SearchMatch
  /** The trimmed query text. */
  readonly q: string
  /** Rows strictly after this keyset in the order rank desc, updated_at desc, id asc. */
  readonly after: SearchKeyset | null
  readonly size: number
}

/** One ranked candidate plus its visibility; a window keeps invisible rows so keysets advance. */
export interface SearchWindowRow {
  readonly id: string
  readonly rankText: string
  readonly updatedText: string
  readonly visible: boolean
}

/** A hit before HTML escaping: `snippet` is raw text with private start/stop markers. */
export interface SearchHitRow {
  readonly id: string
  readonly type: EntityType
  readonly title: string
  readonly projectId: string | null
  readonly updatedAt: Date
  readonly snippet: string | null
  readonly url: string
}

/** A trail event's position, time and `details.updated` count. */
export interface SearchTrailMark {
  readonly seq: number
  readonly at: Date
  readonly updated: number | null
}

/** A quick-switcher candidate: a live doc and the title, alias or heading text that matched. */
export interface DocSwitchRow {
  readonly docId: string
  readonly title: string
  readonly icon: string | null
  readonly projectId: string | null
  readonly projectKey: string | null
  readonly match: "title" | "alias" | "heading"
  readonly text: string
  readonly updatedAt: Date
}

export interface SearchReadsShape {
  /** One ranked candidate window; visibility is reported per row, not filtered. */
  readonly listWindow: (
    viewer: Actor,
    request: SearchWindowRequest,
  ) => Effect.Effect<ReadonlyArray<SearchWindowRow>>
  /**
   * Hit rows for `ids` (any order); ids that no longer resolve are missing. A non-empty `q` builds
   * `ts_headline` snippets with `SNIPPET_MARK_START`/`SNIPPET_MARK_END` around matches; otherwise
   * snippets are empty.
   */
  readonly listHits: (
    ids: ReadonlyArray<string>,
    q: string,
  ) => Effect.Effect<ReadonlyArray<SearchHitRow>>
  /** The ids among `ids` that pass `filter` and that `viewer` can see. */
  readonly listVisibleIds: (
    viewer: Actor,
    filter: SearchFilter,
    ids: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<string>>
  /** `userId`'s most recently opened items visible to `viewer`, newest first. */
  readonly listRecentHits: (
    viewer: Actor,
    userId: UserId,
    limit: number,
  ) => Effect.Effect<ReadonlyArray<SearchHitRow>>
  /** Tasks whose key (`ENG-14`) starts with `q`, case-insensitively, by number. */
  readonly listTaskKeyHits: (
    viewer: Actor,
    q: string,
    limit: number,
  ) => Effect.Effect<ReadonlyArray<SearchHitRow>>
  /** Entities whose title contains `q` or is trigram-similar, prefix matches first. */
  readonly listTitleHits: (
    viewer: Actor,
    q: string,
    limit: number,
  ) => Effect.Effect<ReadonlyArray<SearchHitRow>>
  /**
   * Live docs `viewer` can see whose title, an alias or a heading matches `q`: as a prefix, a
   * substring, the letters of `q` in order (fuzzy), or trigram-similar. Best matches first, at
   * most `limit` rows; one doc may come back once per matching text. With `tags`, only docs
   * carrying each of them (or a tag nested under it); an empty `q` then lists those docs by title,
   * most recently updated first.
   */
  readonly listDocSwitchHits: (
    viewer: Actor,
    q: string,
    limit: number,
    tags: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<DocSwitchRow>>
  /** The latest trail event with `action`. */
  readonly findLatestTrailMark: (action: string) => Effect.Effect<SearchTrailMark | undefined>
}

export class SearchReads extends Context.Service<SearchReads, SearchReadsShape>()(
  "@audit/application/SearchReads",
) {}
