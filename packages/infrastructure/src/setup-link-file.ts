/**
 * Stores the first-run setup link in `<DATA_DIR>/setup-link`, readable only by the server's user
 * (0600), so it stays out of log sinks while an operator with shell access can still read it.
 */
import { SetupLinkDrop } from "@audit/application/identity/ports"
import { AppConfig } from "@audit/application/shared/config"
import { Effect, Layer } from "effect"
import { chmod, mkdir, rm, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"

export const SETUP_LINK_FILE = "setup-link"

export const setupLinkFileLayer = Layer.effect(
  SetupLinkDrop,
  Effect.gen(function* () {
    const config = yield* AppConfig
    const path = resolve(join(config.dataDir, SETUP_LINK_FILE))
    return SetupLinkDrop.of({
      store: (url) =>
        Effect.promise(async () => {
          await mkdir(config.dataDir, { recursive: true, mode: 0o700 })
          await writeFile(path, `${url}\n`, { mode: 0o600 })
          // An existing file keeps its mode on overwrite.
          await chmod(path, 0o600)
          return path
        }),
      remove: Effect.promise(() => rm(path, { force: true })),
    })
  }),
)
