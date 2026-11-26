/**
 * Writes audit entries from outside the command layer: Better Auth's sign-in and security hooks.
 */
import { CurrentActor } from "@audit/domain/actor"
import type { UserId } from "@audit/domain/ids"
import { Authz } from "@audit/application/authz"
import { RequestMeta } from "@audit/application/request"
import { writeTrail } from "@audit/application/trail"
import type { Db } from "@audit/infrastructure/database"
import type { Secrets } from "@audit/application/shared/secrets"
import type { SqlClient } from "effect/sql"
import type { TrailWriter } from "@audit/infrastructure/auth/better-auth"
import { Effect, type ManagedRuntime } from "effect"

export const makeTrailWriter =
  (
    runtime: ManagedRuntime.ManagedRuntime<Db | Authz | Secrets | SqlClient.SqlClient, unknown>,
  ): TrailWriter =>
  (entry) =>
    runtime.runPromise(
      Effect.gen(function* () {
        const authz = yield* Authz
        const userId = entry.actor?.userId as UserId | undefined
        const role = userId === undefined ? null : yield* authz.workspaceRole(userId)
        const { details, ...request } = entry.meta ?? {}
        yield* writeTrail({
          action: entry.action,
          entityId: (entry.entityId as UserId | undefined) ?? null,
          entityType: entry.entityType ?? null,
          ...(details === undefined ? {} : { details }),
        }).pipe(
          Effect.provideService(
            CurrentActor,
            userId === undefined
              ? { _tag: "system", reason: "auth" }
              : { _tag: "user", userId, role: role ?? "guest" },
          ),
          Effect.provideService(RequestMeta, request),
        )
      }),
    )
