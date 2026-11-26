import { AuthSessionLookup } from "@audit/application/identity/ports"
import type { UserId } from "@audit/domain/ids"
import { Effect, Layer } from "effect"
import type { AuthHandle } from "./better-auth.ts"

/** Better Auth as the session lookup the application resolves requests with. */
export const authSessionLookupLayer = (auth: AuthHandle) =>
  Layer.succeed(AuthSessionLookup, {
    lookup: (headers, { disableRefresh }) =>
      Effect.map(
        Effect.promise(() => auth.getSession(headers, { disableRefresh })),
        (found) =>
          found === null
            ? null
            : {
                sessionId: found.session.id,
                userId: found.user.id as UserId,
                updatedAt: found.session.updatedAt,
              },
      ),
  })
