import { HttpApiMiddleware } from "effect/http-api"
import { RpcMiddleware } from "effect/rpc"
import { CurrentActor } from "@audit/domain/actor"
import { Unauthorized as DomainUnauthorized } from "@audit/domain/errors"
import { Unauthorized } from "./errors.ts"

/** Resolves the Better Auth session cookie into the `CurrentActor` for every protected endpoint. */
export class Authentication extends HttpApiMiddleware.Service<
  Authentication,
  { provides: CurrentActor }
>()("@audit/contracts/Authentication", { error: Unauthorized }) {}

/** Resolves the session cookie sent with the `/rpc` WebSocket upgrade into the `CurrentActor`. */
export class RpcAuthentication extends RpcMiddleware.Service<
  RpcAuthentication,
  { provides: CurrentActor }
>()("@audit/contracts/RpcAuthentication", { error: DomainUnauthorized }) {}
