/**
 * Realtime fan-out over in-memory ports: the access store counts its lookups, so these tests see
 * how many authorization queries an event costs.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { AccessStore, authzLayer } from "@audit/application/authz"
import { RealtimeReads } from "@audit/application/realtime/ports"
import { Realtime } from "@audit/application/realtime/realtime"
import { EventBus } from "@audit/application/shared/event-bus"
import { IdGenerator } from "@audit/application/shared/ids"
import { type Actor, CurrentActor } from "@audit/domain/actor"
import type { DomainEvent } from "@audit/domain/events"
import type { DocId, EntityId, UserId } from "@audit/domain/ids"
import { defaultWorkspaceSettings } from "@audit/domain/identity/schema"
import type { ResourceRole } from "@audit/domain/roles"
import { Effect, Layer, ManagedRuntime, PubSub, Stream } from "effect"

const ana = "00000000-0000-7000-8000-00000000000a" as UserId
const ben = "00000000-0000-7000-8000-00000000000b" as UserId
const task = "00000000-0000-7000-8000-0000000000e1" as EntityId
const doc = "00000000-0000-7000-8000-0000000000d1" as DocId

const actor = (userId: UserId): Actor => ({ _tag: "user", userId, role: "member" }) as Actor

const runtimes: Array<ManagedRuntime.ManagedRuntime<Realtime | EventBus, never>> = []
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.dispose()
})

/** Realtime over stub ports; `roles` decides access, `lookups` counts the store's queries. */
const harness = () => {
  const roles = new Map<string, ResourceRole>()
  const lookups = { roleOn: 0, entityExists: 0 }
  const store = Layer.succeed(AccessStore, {
    workspaceRole: () => Effect.succeed("member"),
    roleOn: (userId, entityId) =>
      Effect.sync(() => {
        lookups.roleOn += 1
        return roles.get(`${userId}:${entityId}`) ?? null
      }),
    entityExists: () =>
      Effect.sync(() => {
        lookups.entityExists += 1
        return true
      }),
    workspaceSettings: () => Effect.succeed(defaultWorkspaceSettings),
    rebuild: () => Effect.void,
  })
  const bus = Layer.effect(
    EventBus,
    Effect.gen(function* () {
      const pubsub = yield* Effect.acquireRelease(PubSub.unbounded<DomainEvent>(), PubSub.shutdown)
      return EventBus.of({
        publish: (events) => PubSub.publishAll(pubsub, events).pipe(Effect.asVoid),
        subscribe: Effect.map(PubSub.subscribe(pubsub), Stream.fromSubscription),
      })
    }),
  )
  const reads = Layer.succeed(RealtimeReads, {
    findProjectIdByKey: () => Effect.succeed(undefined),
    listProjectIdsByKeys: () => Effect.succeed([]),
    findDisplayName: () => Effect.succeed(undefined),
  })
  const ids = Layer.succeed(IdGenerator, { uuidV7: () => "boot" })
  const runtime = ManagedRuntime.make(
    Realtime.layer.pipe(
      Layer.provideMerge(bus),
      Layer.provide(authzLayer.pipe(Layer.provide(store))),
      Layer.provide(reads),
      Layer.provide(ids),
    ),
  )
  runtimes.push(runtime)

  const publish = (event: DomainEvent) =>
    runtime.runPromise(
      Effect.flatMap(Effect.service(EventBus), (eventBus) => eventBus.publish([event])),
    )

  /** Subscribes `userId` to `scopes`; resolves once the subscription is live. */
  const subscribe = async (userId: UserId, scopes: ReadonlyArray<string>) => {
    const received: Array<DomainEvent> = []
    const ready = Promise.withResolvers<void>()
    const done = runtime.runPromiseExit(
      Effect.gen(function* () {
        const realtime = yield* Realtime
        yield* realtime.subscribe({ scopes }).pipe(
          Stream.provideService(CurrentActor, actor(userId)),
          Stream.runForEach((message) =>
            Effect.sync(() => {
              if (message._tag === "Hello") ready.resolve()
              else if (message._tag === "Event") received.push(message.event)
            }),
          ),
        )
      }),
    )
    await ready.promise
    return { received, done }
  }

  return { roles, lookups, publish, subscribe }
}

/** Delivery runs on the realtime fiber, so tests poll for what they wait on. */
const eventually = async (check: () => boolean) => {
  for (let i = 0; i < 400 && !check(); i++) await Bun.sleep(5)
}

const taskUpdated: DomainEvent = {
  _tag: "TaskChanged",
  kind: "updated",
  entityId: task,
  projectId: null,
  actorId: null,
  version: null,
  boardId: null,
  key: "T-1",
}

const docChanged = (kind: "edited" | "renamed" | "comment_created"): DomainEvent => ({
  _tag: "DocChanged",
  kind,
  docId: doc,
  entityId: kind === "comment_created" ? ("00000000-0000-7000-8000-0000000000c1" as EntityId) : doc,
  projectId: null,
  actorId: null,
  version: null,
})

const kinds = (received: ReadonlyArray<DomainEvent>) =>
  received.map((event) => ("kind" in event ? event.kind : event._tag))

describe("realtime fan-out", () => {
  test("an event looks its entity up once and each subscriber's role once per user", async () => {
    const { roles, lookups, publish, subscribe } = harness()
    roles.set(`${ana}:${task}`, "viewer")
    roles.set(`${ben}:${task}`, "viewer")
    // Ana has two tabs open.
    const watchers = [
      await subscribe(ana, [`entity:${task}`]),
      await subscribe(ana, [`entity:${task}`]),
      await subscribe(ben, [`entity:${task}`]),
    ]
    await publish(taskUpdated)
    await eventually(() => watchers.every((watcher) => watcher.received.length > 0))

    expect(watchers.map((watcher) => watcher.received.length)).toEqual([1, 1, 1])
    expect(lookups).toEqual({ roleOn: 2, entityExists: 1 })
  })

  test("doc content changes go to the doc's own subscribers, not the whole workspace", async () => {
    const { roles, publish, subscribe } = harness()
    roles.set(`${ana}:${doc}`, "viewer")
    roles.set(`${ben}:${doc}`, "viewer")
    roles.set(`${ben}:00000000-0000-7000-8000-0000000000c1`, "viewer")
    const workspace = await subscribe(ana, ["workspace"])
    const open = await subscribe(ben, [`entity:${doc}`])
    await publish(docChanged("edited"))
    await publish(docChanged("comment_created"))
    await publish(docChanged("renamed"))
    await eventually(() => workspace.received.length > 0 && open.received.length === 3)

    expect(kinds(workspace.received)).toEqual(["renamed"])
    expect(kinds(open.received)).toEqual(["edited", "comment_created", "renamed"])
  })

  test("a tag change reaches workspace subscribers who can read the entity, and no one else", async () => {
    const { roles, publish, subscribe } = harness()
    roles.set(`${ana}:${task}`, "viewer")
    const reader = await subscribe(ana, ["workspace"])
    const outsider = await subscribe(ben, ["workspace"])
    roles.set(`${ben}:${doc}`, "viewer")
    const tagsChanged = (entityId: EntityId): DomainEvent => ({
      _tag: "TagsChanged",
      entityId,
      projectId: null,
      actorId: null,
      version: null,
    })
    await publish(tagsChanged(task))
    // Ben can read the doc: its change arriving alone shows the task's was held back.
    await publish(tagsChanged(doc))
    await eventually(() => reader.received.length > 0 && outsider.received.length > 0)

    expect(reader.received.map((event) => event.entityId)).toEqual([task])
    expect(outsider.received.map((event) => event.entityId)).toEqual([doc])
  })
})
