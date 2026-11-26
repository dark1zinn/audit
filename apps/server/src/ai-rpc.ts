/**
 * Streaming assistant RPC. Closing the client stream interrupts the turn, which stops further
 * model calls (see `chatTurn` in core).
 */
import { RequestMeta } from "@audit/application/request"
import { chatTurn } from "@audit/application/ai/assistant"
import { AiRpcs } from "@audit/contracts/ai/rpc"
import { Effect, Stream } from "effect"

export const AiRpcLive = AiRpcs.toLayer(
  Effect.succeed({
    "ai.chat": (input) => chatTurn(input).pipe(Stream.provideService(RequestMeta, {})),
  }),
)
