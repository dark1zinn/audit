import type { UserActor } from "@audit/domain/actor"
import type { DocId } from "@audit/domain/ids"
import type { updateLinks } from "@audit/editor/ydoc"
import { Context, Effect } from "effect"

/** An edit of a live doc's Y.Doc, such as `updateLinks` with a change. */
export type LiveEdit = (ydoc: Parameters<typeof updateLinks>[0]) => void

export interface LiveDocumentsShape {
  /** True while a collaboration session holds the doc in memory; its stored state must not be replaced. */
  readonly isOpen: (docId: DocId) => boolean
  /**
   * Applies `edit` (link attribute updates, `updateLinks`) to the doc's live session, so it merges
   * with what its editors type meanwhile; the session then saves as `actor`. Nothing happens when
   * the doc is not open. Call it after the commit that stored the same change: the session's save
   * runs in a transaction of its own.
   */
  readonly updateLinks: (docId: DocId, edit: LiveEdit, actor: UserActor) => Effect.Effect<void>
}

/** Docs open in the collaboration server. Without a collaboration server, none are open. */
export const LiveDocuments = Context.Reference<LiveDocumentsShape>(
  "@audit/application/LiveDocuments",
  {
    defaultValue: () => ({ isOpen: () => false, updateLinks: () => Effect.void }),
  },
)
