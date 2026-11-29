/**
 * First-run protection: until the workspace exists, claiming it needs a one-time token, either
 * SETUP_TOKEN from the environment or one generated at start. A generated token never goes into
 * the logs: its setup link is stored through `SetupLinkDrop` (a file only the server's user can
 * read) and the log names only where. It is destroyed after use.
 */
import { setupStatus } from "./queries.ts"
import { SetupLinkDrop } from "./ports.ts"
import { AppConfig } from "../shared/config.ts"
import { generateToken } from "../shared/tokens.ts"
import { Context, Effect, Layer, Option, Redacted } from "effect"
import { timingSafeEqual } from "node:crypto"

export interface SetupTokenShape {
  readonly matches: (candidate: string) => Effect.Effect<boolean>
  readonly destroy: Effect.Effect<void>
}

export class SetupToken extends Context.Service<SetupToken, SetupTokenShape>()(
  "@audit/application/SetupToken",
) {
  static readonly layer = Layer.effect(
    SetupToken,
    Effect.gen(function* () {
      const config = yield* AppConfig
      const drop = yield* SetupLinkDrop
      const { needsSetup } = yield* setupStatus
      let token: string | null = null
      if (!needsSetup) {
        yield* drop.remove
      } else if (Option.isSome(config.setupToken)) {
        token = Redacted.value(config.setupToken.value)
        yield* Effect.logWarning("Workspace not set up yet: open /setup with the SETUP_TOKEN")
      } else {
        token = generateToken()
        const url = new URL(`/setup?token=${encodeURIComponent(token)}`, config.url)
        const where = yield* drop.store(url.toString())
        yield* Effect.logWarning(`Workspace not set up yet: open the setup link stored in ${where}`)
      }
      return SetupToken.of({
        matches: (candidate) =>
          Effect.sync(() => {
            if (token === null) return false
            const a = Buffer.from(token)
            const b = Buffer.from(candidate)
            return a.length === b.length && timingSafeEqual(a, b)
          }),
        destroy: Effect.gen(function* () {
          token = null
          yield* drop.remove
        }),
      })
    }),
  )
}
