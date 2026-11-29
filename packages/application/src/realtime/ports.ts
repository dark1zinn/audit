import type { ProjectId, UserId } from "@audit/domain/ids"
import { Context, type Effect } from "effect"

/** The lookups realtime subscriptions and presence need to resolve their scopes. */
export interface RealtimeReadsShape {
  readonly findProjectIdByKey: (key: string) => Effect.Effect<ProjectId | undefined>
  /** The ids of the projects whose key is among `keys`; unknown keys are skipped. */
  readonly listProjectIdsByKeys: (
    keys: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<ProjectId>>
  readonly findDisplayName: (userId: UserId) => Effect.Effect<string | undefined>
}

export class RealtimeReads extends Context.Service<RealtimeReads, RealtimeReadsShape>()(
  "@audit/application/RealtimeReads",
) {}
