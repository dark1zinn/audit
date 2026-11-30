/**
 * The graph of docs and what they connect to (`GET /api/graph`), and unlinked mentions: other
 * docs naming a doc in their text without linking it.
 */
import { Schema } from "effect"
import { EntityRef } from "../docs/schema.ts"
import { DocId, EntityId, ProjectId } from "../ids.ts"

/** What a graph node stands for: an entity type, or a tag (not an entity). */
export const GraphNodeType = Schema.Literals([
  "doc",
  "task",
  "event",
  "user",
  "channel",
  "file",
  "tag",
])
export type GraphNodeType = typeof GraphNodeType.Type

/** Node types a graph shows when the query names none. */
export const DEFAULT_GRAPH_TYPES: ReadonlyArray<GraphNodeType> = [
  "doc",
  "task",
  "event",
  "user",
  "tag",
]

/** Most nodes one answer holds; more are cut and the answer says `truncated`. */
export const GRAPH_MAX_NODES = 5000
export const GRAPH_DEFAULT_NODES = 2000

const IsoDate = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/))

/**
 * With `root`, the local graph: the root and everything within `depth` links of it (1 or 2).
 * Without, the global graph of a project (`projectId`) or the whole workspace. `types` is a
 * comma-separated list of node types. `tag` keeps docs and tasks carrying the tag (or a sub-tag),
 * `folder` keeps docs inside that doc, `from`/`to` keep docs, tasks and events last updated in
 * those days (inclusive, UTC). `limit` caps the nodes.
 */
export const GraphQuery = Schema.Struct({
  root: Schema.optionalKey(EntityId),
  depth: Schema.optionalKey(
    Schema.FiniteFromString.check(Schema.isBetween({ minimum: 1, maximum: 2 })),
  ),
  types: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  projectId: Schema.optionalKey(ProjectId),
  tag: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  folder: Schema.optionalKey(DocId),
  from: Schema.optionalKey(IsoDate),
  to: Schema.optionalKey(IsoDate),
  limit: Schema.optionalKey(
    Schema.FiniteFromString.check(Schema.isBetween({ minimum: 1, maximum: GRAPH_MAX_NODES })),
  ),
})
export type GraphQuery = typeof GraphQuery.Type

/**
 * A node the caller can see. Entity nodes carry `ref` (its route fields); tag nodes have the id
 * `tag:<path>` and the path as title. `depth` is the distance from the root in a local graph.
 */
export const GraphNode = Schema.Struct({
  id: Schema.String,
  type: GraphNodeType,
  title: Schema.String,
  ref: Schema.optionalKey(EntityRef),
  depth: Schema.optionalKey(Schema.Int),
})
export type GraphNode = typeof GraphNode.Type

/** A link between two listed nodes: a reference kind (`wikilink`, `mention`, …) or `tag`. */
export const GraphEdge = Schema.Struct({
  source: Schema.String,
  target: Schema.String,
  kind: Schema.String,
})
export type GraphEdge = typeof GraphEdge.Type

export const Graph = Schema.Struct({
  nodes: Schema.Array(GraphNode),
  edges: Schema.Array(GraphEdge),
  /** More nodes matched than the limit allowed. */
  truncated: Schema.Boolean,
})
export type Graph = typeof Graph.Type

/** Another doc that names this one (its title or an alias) in plain text without linking it. */
export const UnlinkedMention = Schema.Struct({
  sourceId: DocId,
  sourceTitle: Schema.String,
  projectKey: Schema.NullOr(Schema.String),
  /** The name as written in the source. */
  text: Schema.String,
  snippet: Schema.String,
  /** Unlinked occurrences in the source (at most 20 are counted). */
  count: Schema.Int,
  /** The caller may edit the source, so may turn the mention into a link. */
  canLink: Schema.Boolean,
})
export type UnlinkedMention = typeof UnlinkedMention.Type

/** Turns the first unlinked mention of `docId` in `sourceId` into a wikilink. */
export const LinkMentionInput = Schema.Struct({ sourceId: DocId })
export type LinkMentionInput = typeof LinkMentionInput.Type
