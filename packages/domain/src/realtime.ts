/**
 * What the realtime and presence streams carry: subscription scopes, sequenced domain events and
 * who is viewing a scope. The RPC contract over them lives in `@audit/contracts/realtime`.
 */
import { Schema } from "effect"
import { DomainEvent } from "./events.ts"
import { EntityId, UserId } from "./ids.ts"

/**
 * Subscription scopes: `workspace` (members, teams, settings), `project:<KEY>`, `channel:<id>`,
 * `entity:<id>` and `inbox` (the subscriber's notifications).
 */
export const Scope = Schema.String.check(
  Schema.isPattern(
    /^(workspace|inbox|project:[A-Z]{2,6}|channel:[0-9a-f-]{36}|entity:[0-9a-f-]{36})$/,
  ),
)

export const RealtimeEvent = Schema.TaggedStruct("Event", {
  /** Per-connection sequence; the client sends the last one back when it reconnects. */
  seq: Schema.Int,
  event: DomainEvent,
})
/** The replay buffer no longer covers the gap: refetch everything in the subscribed scopes. */
export const RealtimeResync = Schema.TaggedStruct("Resync", { reason: Schema.String })
export const RealtimeMessage = Schema.Union([RealtimeEvent, RealtimeResync])
export type RealtimeMessage = typeof RealtimeMessage.Type

export const SubscribeInput = Schema.Struct({
  scopes: Schema.Array(Scope),
  /** Connection id and last sequence from a previous connection, to replay missed events. */
  resume: Schema.optionalKey(Schema.Struct({ connectionId: Schema.String, lastSeq: Schema.Int })),
})

export type SubscribeInput = typeof SubscribeInput.Type

export const Hello = Schema.TaggedStruct("Hello", { connectionId: Schema.String })
export type Hello = typeof Hello.Type

// --- Presence --------------------------------------------------------------

/**
 * Who is looking at a scope right now. Held in memory only, never stored or audited. Updates are
 * throttled to one per second per user; `presence.update` reports whether it was accepted.
 */
export const PresenceViewer = Schema.Struct({
  userId: UserId,
  name: Schema.String,
  /** Task, board or document the viewer currently has open, if any. */
  focusEntityId: Schema.NullOr(EntityId),
  /** True while this viewer is typing in the scope; clears ~5 s after the last refresh. */
  typing: Schema.Boolean,
})
export type PresenceViewer = typeof PresenceViewer.Type

export const PresenceState = Schema.TaggedStruct("Presence", {
  scope: Scope,
  viewers: Schema.Array(PresenceViewer),
})
export type PresenceState = typeof PresenceState.Type

export const PresenceJoinInput = Schema.Struct({ scope: Scope })
export const PresenceUpdateInput = Schema.Struct({
  scope: Scope,
  focusEntityId: Schema.NullOr(EntityId),
  /** `true` starts or refreshes typing, `false` stops it at once. Never stored. */
  typing: Schema.optionalKey(Schema.Boolean),
})
export const PresenceUpdateResult = Schema.Struct({ accepted: Schema.Boolean })
