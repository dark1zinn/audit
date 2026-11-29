import { Schema } from "effect"
import { Rpc, RpcGroup } from "effect/rpc"
import { Unauthorized } from "@audit/domain/errors"
import {
  Hello,
  PresenceJoinInput,
  PresenceState,
  PresenceUpdateInput,
  PresenceUpdateResult,
  RealtimeEvent,
  RealtimeResync,
  SubscribeInput,
} from "@audit/domain/realtime"
import { RpcAuthentication } from "./http.ts"

export class RealtimeRpcs extends RpcGroup.make(
  Rpc.make("realtime.subscribe", {
    payload: SubscribeInput,
    success: Schema.Union([Hello, RealtimeEvent, RealtimeResync]),
    error: Unauthorized,
    stream: true,
  }),
  Rpc.make("presence.join", {
    payload: PresenceJoinInput,
    success: PresenceState,
    error: Unauthorized,
    stream: true,
  }),
  Rpc.make("presence.update", {
    payload: PresenceUpdateInput,
    success: PresenceUpdateResult,
    error: Unauthorized,
  }),
).middleware(RpcAuthentication) {}
