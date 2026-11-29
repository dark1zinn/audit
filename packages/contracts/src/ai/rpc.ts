import { Schema } from "effect"
import { Rpc, RpcGroup } from "effect/rpc"
import { AiUnavailable } from "@audit/domain/ai/errors"
import { AiChatRpcInput, AiChatStreamMessage } from "@audit/domain/ai/schema"
import { Forbidden, NotFound, ValidationError } from "@audit/domain/errors"
import { RpcAuthentication } from "../http.ts"

/**
 * Streams one assistant turn. Closing the stream interrupts the turn: the fiber stops, the provider
 * request is aborted and no further model calls run.
 */
export class AiRpcs extends RpcGroup.make(
  Rpc.make("ai.chat", {
    payload: AiChatRpcInput,
    success: AiChatStreamMessage,
    error: Schema.Union([Forbidden, NotFound, ValidationError, AiUnavailable]),
    stream: true,
  }),
).middleware(RpcAuthentication) {}
