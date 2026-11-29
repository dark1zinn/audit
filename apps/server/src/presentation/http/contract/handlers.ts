/**
 * The handler table `mountApi` takes: one function per endpoint of `AuditApi`, typed from the
 * contract, so a missing, extra or mistyped handler is a compile error.
 */
import type { AuditApi } from "@audit/contracts/api"
import type { Effect } from "effect"
import type { HttpApi, HttpApiEndpoint, HttpApiGroup } from "effect/http-api"

type ApiGroups = typeof AuditApi extends HttpApi.HttpApi<infer _Id, infer Groups> ? Groups : never

export type GroupId = HttpApiGroup.Identifier<ApiGroups>

type GroupEndpoints<G extends GroupId> = HttpApiGroup.Endpoints<
  HttpApiGroup.WithIdentifier<ApiGroups, G>
>

/** The decoded request: `params`, `query` and `payload`, each present when the endpoint has one. */
export type EndpointRequest<E> = Omit<HttpApiEndpoint.Request<E>, "request" | "endpoint" | "group">

export type EndpointHandler<E extends HttpApiEndpoint.Constraint, R> = (
  request: EndpointRequest<E>,
) => Effect.Effect<
  HttpApiEndpoint.Success<E>["Type"],
  HttpApiEndpoint.Error<E>["Type"] | HttpApiEndpoint.MiddlewareError<E>,
  R | HttpApiEndpoint.MiddlewareProvides<E>
>

export type GroupHandlers<G extends GroupId, R> = {
  readonly [Id in HttpApiEndpoint.Identifier<GroupEndpoints<G>>]: EndpointHandler<
    HttpApiEndpoint.WithIdentifier<GroupEndpoints<G>, Id>,
    R
  >
}

export type ApiHandlers<R> = { readonly [G in GroupId]: GroupHandlers<G, R> }
