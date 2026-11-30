# 0002 — Hono and a layered architecture

Status: accepted · 2026-11-28 (2.0.0, PR #3)

## Context

Up to 1.x the server was one `fetch` function in `server.ts` (since replaced by `main.ts`) that
dispatched by path prefix. `/api/*`, `/rpc`, `/files` and `/ical` went to the Effect router
(`HttpRouter.toWebHandler`, see [0001](./0001-bun-dependency-check.md)); Better Auth, `/collab`,
health checks and the SPA were hand-written branches. Each branch added the request id, security
headers and client address itself, and the 1,165-line `http-api.ts` mixed routing with handlers.
Use cases lived in `@audit/core` next to Drizzle, SQL and `Bun.` calls, and the
authorization policy sat in a Postgres adapter, untestable without a database.

Typed errors also lost their status on the way out: Forbidden, NotFound, Conflict, ValidationError
and RateLimited answered 500 on 144 endpoints.

## Decision

**Hono is the outer router; the Effect `HttpApi` stays the single source of truth for the API.**

- `AuditApi` (`packages/contracts/src/api.ts`) still defines every `/api` endpoint: path, method,
  params, payload, success and error schemas, and the `Authentication` middleware. The web client
  (`apps/web/src/lib/api.ts`, `HttpApiClient.make(AuditApi)`), `GET /api/openapi.json` and
  `docs/api` (`bun run docs:openapi`) are all derived from it, so the client is typed from the same
  definition the server serves and the published OpenAPI document cannot drift from it.
- A contract adapter (`apps/server/src/presentation/http/contract/`) serves `AuditApi` through
  Hono. `route-table.ts` flattens the contract with `HttpApi.reflect`, ordering static segments
  before `:params` as the Effect router did. `codec.ts` decodes requests and encodes responses with
  the endpoint's own schemas, answering each declared error with its status. `handlers.ts` types
  the handler table from the contract, so a missing, extra or mistyped handler is a compile error.
- Every other route (Better Auth, `/collab` and `/rpc` upgrades, uploads, exports, `/files`,
  `/ical`, health checks, the SPA) is a plain Hono route in `apps/server/src/presentation/http/app.ts`
  behind one middleware chain: request id, security headers, origin guard, client address and
  access log. `Bun.serve` only listens and dispatches WebSocket events.

Hono was chosen over keeping Effect's router for the whole process because the non-contract routes
(raw bodies, streaming uploads and downloads, WebSocket upgrades, Better Auth's own handler,
static files) do not fit an `HttpApi` definition, and Hono gives them, together with the contract
routes, one router and one middleware chain on Bun's `Request`/`Response` instead of hand-written
path dispatch. Keeping `HttpApi` as the contract keeps what Effect does well: schemas, typed
errors, the typed client and OpenAPI.

Before the switch every GET endpoint was compared against the Effect router on seeded data: 229
requests, 0 differences.

## Layers

| Layer          | Package                                             | Owns                                                                                                                                                                      |
| -------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Domain         | `packages/domain`                                   | Ids, roles and permissions, domain errors (no HTTP status), events, `*/schema.ts`                                                                                         |
| Contracts      | `packages/contracts`                                | The `AuditApi` `HttpApi` (`<feature>/api.ts`), the `Authentication` middleware, the realtime and AI RPC groups, the collab close code, errors annotated with their status |
| Application    | `packages/application`                              | Use cases (`Command.make` in `command.ts`), queries, authorization and other policies, every port (`<context>/ports.ts`)                                                  |
| Infrastructure | `packages/infrastructure`                           | Adapters for the ports: Postgres persistence (`persistence/`), pg-boss, Better Auth, mail, push, AI providers, backups                                                    |
| Presentation   | `apps/server/src/presentation`                      | The Hono app, the contract adapter and route modules (`http/api/`), RPC, collaboration, job workers                                                                       |
| Composition    | `apps/server/src/main.ts`, `cli.ts`, `composition/` | Build the runtimes and wire every layer together                                                                                                                          |

Around them, `packages/db` holds the Drizzle schema and migrations, and `packages/editor` and
`packages/i18n` are libraries shared by the web client and the server.

## The dependency rule

Dependencies point inwards: domain ← contracts / application ← infrastructure / presentation, with
the composition roots wiring them. `apps/server/test/dependency-rule.test.ts` enforces it on every
import form (scanned with `Bun.Transpiler.scanImports`), with no allowlist:

- Domain, contracts and application list what they may import. Application imports only the domain,
  the shared libraries and Effect's non-transport modules: no Drizzle, SQL, HTTP, `Bun.` or
  third-party I/O. Contracts import only the domain and Effect.
- Infrastructure must not import contracts, the server, the web client or Hono. Presentation must
  not import infrastructure, `packages/db`, Drizzle, SQL, pg-boss or Better Auth; it reaches them
  only through application ports.
- Composition roots may import any package but reach presentation only through its entry modules,
  and do no HTTP routing themselves.
- `packages/db` imports only Drizzle; `packages/editor` and `packages/i18n` import no workspace
  package and no runtime.
- Relative imports must stay inside their package.

## Consequences

- Policies such as authorization (`packages/application/test/authz-policy.test.ts`) and the command
  pipeline are unit-tested over in-memory ports; use-case tests run through the real adapters via
  `packages/testkit`.
- Each declared error answers its real status, and the OpenAPI document lists it.
- Adding an endpoint means adding it to the contract, a handler in `presentation/http/api/`, and
  regenerating `docs/api`; the compiler catches a missing handler and
  `apps/server/test/route-table.test.ts` checks every contract route is reached by its own path.
- The adapter re-implements what Effect's HttpApi server does (decoding, error encoding, route
  order), so Effect upgrades that change `HttpApi` need `apps/server/test/http-contract-adapter.test.ts`
  to stay green.
- Hono runs the first matching route while the Effect router preferred static segments; the route
  table's ordering keeps the old behaviour and must be kept when routes are added by hand.
- More packages and ports than before: a new side effect needs a port in application and an adapter
  in infrastructure.
