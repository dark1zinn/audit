import { afterAll, beforeAll, expect, test } from "bun:test"
import { SetupToken } from "@audit/application/identity/setup-token"
import { SETUP_LINK_FILE, setupLinkFileLayer } from "@audit/infrastructure/setup-link-file"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { Effect, Layer, Logger } from "effect"
import { readFile, stat } from "node:fs/promises"
import { join } from "node:path"

let database: TestDatabase

beforeAll(async () => {
  database = await makeTestDatabase()
}, 60_000)

afterAll(() => database.drop())

test("a generated setup token reaches the operator through a private file, not the log", async () => {
  const logged: string[] = []
  const capture = Logger.make(({ message }) => {
    logged.push(JSON.stringify(message))
  })
  const path = join(database.config.dataDir, SETUP_LINK_FILE)

  const outcome = await database.runtime.runPromise(
    Effect.gen(function* () {
      const setupToken = yield* SetupToken
      const link = (yield* Effect.promise(() => readFile(path, "utf8"))).trim()
      const mode = (yield* Effect.promise(() => stat(path))).mode & 0o777
      const token = new URL(link).searchParams.get("token") ?? ""
      const accepted = yield* setupToken.matches(token)
      yield* setupToken.destroy
      const removed = yield* Effect.promise(() =>
        stat(path).then(
          () => false,
          () => true,
        ),
      )
      return { token, mode, accepted, removed }
    }).pipe(
      Effect.provide(
        SetupToken.layer.pipe(
          Layer.provide(Layer.merge(setupLinkFileLayer, Logger.layer([capture]))),
        ),
      ),
    ),
  )

  expect(outcome.token.length).toBeGreaterThan(0)
  expect(outcome).toMatchObject({ mode: 0o600, accepted: true, removed: true })
  expect(logged.join("\n")).toContain(path)
  expect(logged.join("\n")).not.toContain(outcome.token)
})
