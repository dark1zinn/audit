import { describe, expect, test } from "bun:test"
import * as Command from "@audit/application/command"
import { EventBus } from "@audit/application/shared/event-bus"
import { Transactions } from "@audit/application/shared/transactions"
import { emit, TrailStore, type TrailStoreShape } from "@audit/application/trail"
import { CurrentActor } from "@audit/domain/actor"
import type { DomainEvent } from "@audit/domain/events"
import type { UserId } from "@audit/domain/ids"
import { Effect, Exit, Schema } from "effect"

/** Command pipeline services backed by in-memory stubs that log what happens in order. */
const harness = () => {
  const log: Array<string> = []
  const published: Array<DomainEvent> = []
  let depth = 0
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(
        Transactions,
        Transactions.of({
          withTransaction: (inner) =>
            Effect.suspend(() => {
              depth++
              return inner.pipe(
                Effect.onExit((exit) =>
                  Effect.sync(() => {
                    depth--
                    if (depth === 0) log.push(Exit.isSuccess(exit) ? "commit" : "rollback")
                  }),
                ),
              )
            }),
        }),
      ),
      Effect.provideService(
        EventBus,
        EventBus.of({
          publish: (events) =>
            Effect.sync(() => {
              if (events.length > 0) log.push("publish")
              published.push(...events)
            }),
          subscribe: Effect.die("unused"),
        }),
      ),
      Effect.provideService(TrailStore, {
        append: () => Effect.void,
      } as unknown as TrailStoreShape),
      Effect.provideService(
        Command.IdempotencyStore,
        Command.IdempotencyStore.of({
          claim: () => Effect.succeed({ _tag: "Claimed" }),
          complete: () => Effect.void,
        }),
      ),
      Effect.provideService(CurrentActor, {
        _tag: "user",
        userId: "00000000-0000-7000-8000-000000000001" as UserId,
        role: "member",
      } as never),
    )
  return { log, published, provide }
}

const event = (name: string) => ({ _tag: "MembersChanged", name }) as unknown as DomainEvent

const inner = Command.make("test.inner", {
  input: Schema.Struct({}),
  output: Schema.Void,
  authorize: () => Effect.void,
  run: () => emit(event("inner")),
})

const outer = (fail: boolean) =>
  Command.make("test.outer", {
    input: Schema.Struct({}),
    output: Schema.Void,
    authorize: () => Effect.void,
    run: () =>
      Effect.gen(function* () {
        yield* inner.execute({})
        yield* emit(event("outer"))
        if (fail) return yield* Effect.fail("boom" as const)
      }),
  })

describe("nested commands", () => {
  test("do not publish when the enclosing command rolls back", async () => {
    const { log, published, provide } = harness()
    const exit = await Effect.runPromiseExit(provide(outer(true).execute({})))
    expect(Exit.isFailure(exit)).toBe(true)
    expect(published).toEqual([])
    expect(log).toEqual(["rollback"])
  })

  test("publish their events with the enclosing command, after it commits", async () => {
    const { log, published, provide } = harness()
    await Effect.runPromise(provide(outer(false).execute({})))
    expect(log).toEqual(["commit", "publish"])
    expect(published).toEqual([event("inner"), event("outer")])
  })
})

describe("prepare", () => {
  test("runs after authorize and before the transaction, and hands its result to run", async () => {
    const { provide } = harness()
    const steps: Array<string> = []
    const parse = Command.make("test.prepare", {
      input: Schema.Struct({ text: Schema.String }),
      output: Schema.String,
      authorize: () => Effect.sync(() => void steps.push("authorize")),
      prepare: (input) =>
        Effect.sync(() => {
          steps.push("prepare")
          return input.text.toUpperCase()
        }),
      run: (_, parsed) =>
        Effect.sync(() => {
          steps.push("run")
          return parsed
        }),
    })
    const output = await Effect.runPromise(
      provide(
        parse.execute({ text: "md" }).pipe(
          Effect.provideService(
            Transactions,
            Transactions.of({
              withTransaction: (inner) =>
                Effect.sync(() => void steps.push("begin")).pipe(Effect.andThen(inner)),
            }),
          ),
        ),
      ),
    )
    expect(output).toBe("MD")
    expect(steps).toEqual(["authorize", "prepare", "begin", "run"])
  })
})
