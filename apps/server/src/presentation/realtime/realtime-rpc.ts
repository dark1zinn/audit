import { Presence } from "@audit/application/realtime/presence"
import { Realtime } from "@audit/application/realtime/realtime"
import { RealtimeRpcs } from "@audit/contracts/realtime"
import { Effect } from "effect"

/** The realtime and presence RPCs, served by the application's fan-out and presence services. */
export const RealtimeRpcLive = RealtimeRpcs.toLayer(
  Effect.gen(function* () {
    const realtime = yield* Realtime
    const presence = yield* Presence
    return {
      "realtime.subscribe": (input) => realtime.subscribe(input),
      "presence.join": (input) => presence.join(input.scope),
      "presence.update": (input) => presence.update(input),
    }
  }),
)
