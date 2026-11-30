import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { CommandErrors } from "../errors.ts"
import { Authentication } from "../http.ts"
import { DocId } from "@audit/domain/ids"
import { DocNode } from "@audit/domain/docs/schema"
import { Graph, GraphQuery, LinkMentionInput, UnlinkedMention } from "@audit/domain/graph/schema"

/** The permission-filtered graph, and a doc's unlinked mentions. */
export const GraphApi = HttpApiGroup.make("graph")
  .add(
    HttpApiEndpoint.get("get", "/api/graph", {
      query: GraphQuery,
      success: Graph,
      error: CommandErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("unlinkedMentions", "/api/docs/:docId/unlinked-mentions", {
      params: { docId: DocId },
      success: Schema.Array(UnlinkedMention),
      error: CommandErrors,
    }),
  )
  .add(
    /** Turns the source's first unlinked mention of the doc into a `[[wikilink]]`. */
    HttpApiEndpoint.post("linkMention", "/api/docs/:docId/unlinked-mentions/link", {
      params: { docId: DocId },
      payload: LinkMentionInput,
      success: DocNode,
      error: CommandErrors,
    }),
  )
  .middleware(Authentication)
