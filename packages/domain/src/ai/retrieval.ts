import { Schema } from "effect"
import { EntityType } from "../entity.ts"
import { EntityId, ProjectId } from "../ids.ts"

/** Narrows retrieval; visibility is always applied on top of this by the server. */
export const RetrievalScope = Schema.Struct({
  projectId: Schema.optionalKey(ProjectId),
  types: Schema.optionalKey(Schema.Array(EntityType)),
})
export type RetrievalScope = typeof RetrievalScope.Type

/** One retrieved chunk. `text` is the chunk text the model may cite; `url` navigates to the item. */
export const RetrievedChunk = Schema.Struct({
  entityId: EntityId,
  type: EntityType,
  title: Schema.String,
  chunk: Schema.Number,
  text: Schema.String,
  url: Schema.String,
  /** For a doc chunk, the block id and text of the heading its section starts at. */
  anchor: Schema.NullOr(Schema.String),
  heading: Schema.NullOr(Schema.String),
  /** The wikilink an answer cites the chunk with (`[[Doc#Heading]]`, lossless); null for messages and events. */
  cite: Schema.NullOr(Schema.String),
  projectId: Schema.NullOr(ProjectId),
  score: Schema.Number,
})
export type RetrievedChunk = typeof RetrievedChunk.Type
