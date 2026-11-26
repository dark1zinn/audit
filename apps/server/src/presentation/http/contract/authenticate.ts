import type { RequestMetaShape } from "@audit/application/request"
import type { Actor } from "@audit/domain/actor"
import { Unauthorized } from "@audit/domain/errors"
import { Effect } from "effect"
import type { Context } from "hono"
import { Sessions } from "@audit/application/identity/sessions"
import type { AppEnv } from "../env.ts"

/**
 * Resolves the session cookie into the acting user. A session still waiting on its second factor
 * may only reach the `me` group, which is where the user enrols.
 */
export const authenticate = (
  group: string,
  headers: Headers,
): Effect.Effect<Extract<Actor, { _tag: "user" }>, Unauthorized, Sessions> =>
  Effect.gen(function* () {
    const sessions = yield* Sessions
    const resolved = yield* sessions.resolve(headers)
    if (resolved.twoFactorRequired && group !== "me") {
      return yield* new Unauthorized({ message: "two_factor_required" })
    }
    return resolved.actor
  })

/** Where the request came from, recorded with every audit entry it causes. */
export const requestMeta = (c: Context<AppEnv>): RequestMetaShape => {
  const ip = c.var.clientIp
  const userAgent = c.req.header("user-agent")
  return {
    ...(ip === undefined ? {} : { ip }),
    ...(userAgent === undefined ? {} : { userAgent }),
    requestId: c.var.requestId,
  }
}
