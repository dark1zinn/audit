/**
 * The graph: entities as nodes, references and tags as edges, cut to what the caller can see.
 *
 * Nodes the caller cannot see are left out (never blank), and edges to them are dropped. A local
 * graph only walks through visible nodes, so a hidden doc never connects two visible ones. Tags
 * are not entities: a tag node exists only because a visible entity carries it.
 */
import { CurrentActor } from "@audit/domain/actor"
import type { EntityRef } from "@audit/domain/docs/schema"
import type { EntityType } from "@audit/domain/entity"
import { NotFound, ValidationError } from "@audit/domain/errors"
import {
  DEFAULT_GRAPH_TYPES,
  GRAPH_DEFAULT_NODES,
  type Graph,
  type GraphEdge,
  type GraphNode,
  GraphNodeType,
  type GraphQuery,
} from "@audit/domain/graph/schema"
import type { EntityId } from "@audit/domain/ids"
import { Effect, Schema } from "effect"
import { type EntityTagRow, type GraphEntityRow, GraphReads } from "./ports.ts"

const tagNodeId = (path: string) => `tag:${path}`

/** Types a global graph starts from; the others join only when linked to one of these. */
const SCOPE_TYPES: ReadonlyArray<EntityType> = ["doc", "task", "event"]

const isNodeType = Schema.is(GraphNodeType)

const parseTypes = (types: string | undefined) =>
  Effect.gen(function* () {
    if (types === undefined || types.trim() === "") return DEFAULT_GRAPH_TYPES
    const parsed = [...new Set(types.split(",").map((type) => type.trim()))]
    const unknown = parsed.find((type) => !isNodeType(type))
    if (unknown !== undefined) {
      return yield* new ValidationError({
        message: `unknown node type: ${unknown}`,
        field: "types",
      })
    }
    return parsed.filter(isNodeType)
  })

const refOf = (row: GraphEntityRow): EntityRef => ({
  id: row.id,
  type: row.type,
  title: row.title,
  ...(row.projectKey === null ? {} : { projectKey: row.projectKey }),
  ...(row.number === null ? {} : { number: row.number }),
  ...(row.projectKey !== null && row.number !== null
    ? { key: `${row.projectKey}-${row.number}` }
    : {}),
  ...(row.startsAt === null ? {} : { startsAt: row.startsAt.toISOString() }),
  restricted: false,
  deleted: false,
})

/** The nodes of one answer, in insertion order, capped at `limit`. */
class NodeSet {
  readonly nodes = new Map<string, GraphNode>()
  truncated = false
  constructor(private readonly limit: number) {}

  /** Adds the node unless it is there already; false (and `truncated`) once the cap is reached. */
  add(node: GraphNode): boolean {
    if (this.nodes.has(node.id)) return false
    if (this.nodes.size >= this.limit) {
      this.truncated = true
      return false
    }
    this.nodes.set(node.id, node)
    return true
  }

  addEntity(row: GraphEntityRow, depth?: number) {
    return this.add({
      id: row.id,
      type: row.type as GraphNodeType,
      title: row.title,
      ref: refOf(row),
      ...(depth === undefined ? {} : { depth }),
    })
  }

  addTag(path: string, depth?: number) {
    return this.add({
      id: tagNodeId(path),
      type: "tag",
      title: path,
      ...(depth === undefined ? {} : { depth }),
    })
  }

  entityIds() {
    return [...this.nodes.values()]
      .filter((node) => node.type !== "tag")
      .map((node) => node.id as EntityId)
  }
}

/** Every reference and tag edge between two listed nodes, once per kind and direction. */
const edgesAmong = (set: NodeSet, withTags: boolean) =>
  Effect.gen(function* () {
    const reads = yield* GraphReads
    const ids = set.entityIds()
    if (ids.length === 0) return [] as ReadonlyArray<GraphEdge>
    const edges = new Map<string, GraphEdge>()
    for (const row of yield* reads.listEdges(ids)) {
      if (row.sourceId === row.targetId) continue
      if (!set.nodes.has(row.sourceId) || !set.nodes.has(row.targetId)) continue
      edges.set(`${row.sourceId}\u0000${row.targetId}\u0000${row.kind}`, {
        source: row.sourceId,
        target: row.targetId,
        kind: row.kind,
      })
    }
    if (withTags) {
      for (const row of yield* reads.listTagsOf(ids)) {
        const target = tagNodeId(row.path)
        if (!set.nodes.has(row.entityId) || !set.nodes.has(target)) continue
        edges.set(`${row.entityId}\u0000${target}\u0000tag`, {
          source: row.entityId,
          target,
          kind: "tag",
        })
      }
    }
    return [...edges.values()]
  })

const byTitle = (a: GraphEntityRow, b: GraphEntityRow) =>
  a.title.localeCompare(b.title) || a.id.localeCompare(b.id)

/** The root and what lies within `depth` links of it, walking visible nodes only. */
const localGraph = (
  rootId: EntityId,
  depth: number,
  types: ReadonlyArray<GraphNodeType>,
  limit: number,
) =>
  Effect.gen(function* () {
    const reads = yield* GraphReads
    const actor = yield* CurrentActor
    const [root] = yield* reads.listEntities(actor, [rootId])
    if (root === undefined) return yield* new NotFound({ entity: "entity", id: rootId })
    const entityTypes = new Set<string>(types.filter((type) => type !== "tag"))
    const withTags = types.includes("tag")
    const set = new NodeSet(limit)
    set.addEntity(root, 0)
    let entities: ReadonlyArray<EntityId> = [root.id]
    let tags: ReadonlyArray<string> = []
    for (let level = 1; level <= depth && !set.truncated; level++) {
      const nextEntities: EntityId[] = []
      const nextTags: string[] = []
      const neighbourIds = new Set<EntityId>()
      if (entities.length > 0) {
        for (const edge of yield* reads.listEdges(entities)) {
          for (const id of [edge.sourceId, edge.targetId]) {
            if (!set.nodes.has(id)) neighbourIds.add(id)
          }
        }
      }
      if (withTags && tags.length > 0) {
        for (const row of yield* reads.listTagged(actor, tags, limit)) {
          if (!set.nodes.has(row.entityId)) neighbourIds.add(row.entityId)
        }
      }
      const neighbours =
        neighbourIds.size === 0 ? [] : yield* reads.listEntities(actor, [...neighbourIds])
      for (const row of [...neighbours].toSorted(byTitle)) {
        if (entityTypes.has(row.type) && set.addEntity(row, level)) nextEntities.push(row.id)
      }
      if (withTags && entities.length > 0) {
        const paths = new Set((yield* reads.listTagsOf(entities)).map((row) => row.path))
        for (const path of [...paths].toSorted()) {
          if (set.addTag(path, level)) nextTags.push(path)
        }
      }
      entities = nextEntities
      tags = nextTags
    }
    return set
  })

/** A day as a UTC instant; `next` gives the start of the following day. */
const dayStart = (day: string, next = false) => {
  const date = new Date(`${day}T00:00:00.000Z`)
  if (next) date.setUTCDate(date.getUTCDate() + 1)
  return date
}

/** The docs, tasks and events in scope, then the people, channels, files and tags they link to. */
const globalGraph = (query: GraphQuery, types: ReadonlyArray<GraphNodeType>, limit: number) =>
  Effect.gen(function* () {
    const reads = yield* GraphReads
    const actor = yield* CurrentActor
    // A project or folder the caller cannot see answers exactly like a missing one.
    for (const [id, entity] of [
      [query.projectId, "project"],
      [query.folder, "doc"],
    ] as const) {
      if (id === undefined) continue
      const [row] = yield* reads.listEntities(actor, [id])
      if (row === undefined || row.type !== entity) return yield* new NotFound({ entity, id })
    }
    const scopeTypes = SCOPE_TYPES.filter((type) => (types as ReadonlyArray<string>).includes(type))
    const satelliteTypes = new Set<string>(
      types.filter((type) => type !== "tag" && !SCOPE_TYPES.includes(type as EntityType)),
    )
    const withTags = types.includes("tag")
    const tag = query.tag?.trim().replace(/^#/, "").toLowerCase() ?? ""
    const set = new NodeSet(limit)
    const scoped =
      scopeTypes.length === 0
        ? []
        : yield* reads.listScope(
            actor,
            {
              projectId: query.projectId ?? null,
              types: scopeTypes,
              folder: query.folder ?? null,
              tag: tag === "" ? null : tag,
              from: query.from === undefined ? null : dayStart(query.from),
              until: query.to === undefined ? null : dayStart(query.to, true),
            },
            limit + 1,
          )
    for (const row of scoped) set.addEntity(row)
    const scopedIds = set.entityIds()
    if (scopedIds.length > 0 && satelliteTypes.size > 0) {
      const linked = new Set<EntityId>()
      for (const edge of yield* reads.listEdges(scopedIds)) {
        for (const id of [edge.sourceId, edge.targetId]) if (!set.nodes.has(id)) linked.add(id)
      }
      const rows = linked.size === 0 ? [] : yield* reads.listEntities(actor, [...linked])
      for (const row of [...rows].toSorted(byTitle)) {
        if (satelliteTypes.has(row.type)) set.addEntity(row)
      }
    }
    if (withTags && scopedIds.length > 0) {
      const paths = new Set(
        (yield* reads.listTagsOf(scopedIds)).map((row: EntityTagRow) => row.path),
      )
      for (const path of [...paths].toSorted()) set.addTag(path)
    }
    return set
  })

/**
 * `GET /api/graph`: with `root`, the local graph around it (depth 1 by default, at most 2);
 * without, the global graph of a project or the workspace, with its filters. At most `limit`
 * nodes (2,000 by default, 5,000 at most); `truncated` says more matched.
 */
export const graph = (query: GraphQuery) =>
  Effect.gen(function* () {
    const types = yield* parseTypes(query.types)
    const limit = query.limit ?? GRAPH_DEFAULT_NODES
    const withTags = types.includes("tag")
    const set =
      query.root === undefined
        ? yield* globalGraph(query, types, limit)
        : yield* localGraph(query.root, query.depth ?? 1, types, limit)
    const edges = yield* edgesAmong(set, withTags)
    return { nodes: [...set.nodes.values()], edges, truncated: set.truncated } satisfies Graph
  }).pipe(Effect.withSpan("graph.get"))
