/**
 * Streaming assistant RPC. Closing the client stream interrupts the turn, which stops further
 * model calls (see `chatTurn` in core). `RpcAuthenticationLive` provides the acting person and the
 * socket's request origin for the trail.
 */
import { chatTurn } from "@audit/application/ai/assistant"
import { AiRpcs } from "@audit/contracts/ai/rpc"
import { Effect } from "effect"

export const AiRpcLive = AiRpcs.toLayer(
  Effect.succeed({
    "ai.chat": (input) => chatTurn(input),
  }),
)
