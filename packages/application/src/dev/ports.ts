/**
 * Demo seed persistence: the workspace state the seed checks before writing through use cases.
 */
import type { UserId } from "@audit/domain/ids"
import { Context, type Effect } from "effect"

/** Row counts of the content the demo seed creates. */
export interface SeedCounts {
  readonly members: number
  readonly projects: number
  readonly tasks: number
  readonly docs: number
  readonly messages: number
  readonly events: number
}

export interface DevReadsShape {
  readonly countSeedContent: () => Effect.Effect<SeedCounts | undefined>
  /** Any workspace owner. */
  readonly findOwnerId: () => Effect.Effect<UserId | undefined>
}

export class DevReads extends Context.Service<DevReads, DevReadsShape>()(
  "@audit/application/DevReads",
) {}
