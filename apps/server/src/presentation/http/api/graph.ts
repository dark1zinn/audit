/** Handlers for the `graph` API group. */
import { graph } from "@audit/application/graph/queries"
import { linkUnlinkedMention, unlinkedMentions } from "@audit/application/graph/unlinked"
import type { GroupHandlers } from "../contract/handlers.ts"
import type { ServerServices } from "../services.ts"

export const graphHandlers: GroupHandlers<"graph", ServerServices> = {
  get: ({ query }) => graph(query),
  unlinkedMentions: ({ params }) => unlinkedMentions(params.docId),
  linkMention: ({ params, payload }) =>
    linkUnlinkedMention.execute({ docId: params.docId, ...payload }),
}
