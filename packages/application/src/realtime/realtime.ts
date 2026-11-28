/**
 * Realtime fan-out over `/rpc`. Every committed domain event gets a server-wide sequence number and
 * stays in a five-minute replay buffer; subscribers get the events in their scopes that they may
 * see, checked per event, and replay missed events after a reconnect.
 */
import { Authz } from "../authz.ts"
import { EventBus } from "../shared/event-bus.ts"
import { IdGenerator } from "../shared/ids.ts"
import { CurrentActor, actorUserId } from "@audit/domain/actor"
import type { DomainEvent } from "@audit/domain/events"
import type { Hello, RealtimeMessage, SubscribeInput } from "@audit/domain/realtime"
import { Context, Effect, Layer, PubSub, Stream } from "effect"
import { RealtimeReads } from "./ports.ts"

const BUFFER_MS = 5 * 60_000

interface Sequenced {
  readonly seq: number
  readonly at: number
  readonly event: DomainEvent
}

/** Events about the workspace itself go to every `workspace` subscriber. */
const workspaceEvents: Partial<Record<DomainEvent["_tag"], true>> = {
  MembersChanged: true,
  DocChanged: true,
  InvitesChanged: true,
  TeamsChanged: true,
  WorkspaceUpdated: true,
  ProfileUpdated: true,
}

/** Event kinds announcing a soft deletion, after which `entity.read` fails for everyone. */
const deletionKinds: Partial<Record<string, true>> = { deleted: true, comment_deleted: true }

interface Subscription {
  readonly workspace: boolean
  /** The subscriber's user id, used for `inbox` routing. */
  readonly userId: string | null
  readonly inbox: boolean
  readonly projectIds: ReadonlySet<string>
  readonly entityIds: ReadonlySet<string>
}

const inScope = (subscription: Subscription, event: DomainEvent): boolean => {
  // Notifications and per-user read state go only to their recipient, whichever scopes they hold.
  if (event._tag === "NotificationChanged" || event._tag === "ReadStateChanged") {
    return subscription.inbox && subscription.userId === event.userId
  }
  if (subscription.workspace && workspaceEvents[event._tag] === true) return true
  if (event.projectId !== null && subscription.projectIds.has(event.projectId)) return true
  if (event.entityId !== null && subscription.entityIds.has(event.entityId)) return true
  // Channel events are routed to every `channel:<id>` subscriber of their channel.
  if ("channelId" in event && subscription.entityIds.has(event.channelId)) return true
  // Calendar and event events are routed to every `entity:<calendarId>` subscriber of the calendar.
  if ("calendarId" in event && subscription.entityIds.has(event.calendarId)) return true
  // Comments are routed to the task they belong to, so `entity:<taskId>` sees them.
  return event._tag === "CommentChanged" && subscription.entityIds.has(event.taskId)
}

export interface RealtimeShape {
  readonly subscribe: (
    input: SubscribeInput,
  ) => Stream.Stream<Hello | RealtimeMessage, never, CurrentActor>
}

export class Realtime extends Context.Service<Realtime, RealtimeShape>()(
  "@audit/application/Realtime",
) {
  static readonly layer = Layer.effect(
    Realtime,
    Effect.gen(function* () {
      const bus = yield* EventBus
      const authz = yield* Authz
      const reads = yield* RealtimeReads
      /** A fresh id per process start: resuming across restarts always resyncs. */
      const bootId = (yield* IdGenerator).uuidV7()
      const buffer: Array<Sequenced> = []
      const live = yield* Effect.acquireRelease(PubSub.unbounded<Sequenced>(), PubSub.shutdown)
      let seq = 0

      const events = yield* bus.subscribe
      yield* events.pipe(
        Stream.runForEach((event) =>
          Effect.suspend(() => {
            const now = Date.now()
            const item = { seq: ++seq, at: now, event }
            buffer.push(item)
            while (buffer.length > 0 && buffer[0]!.at < now - BUFFER_MS) buffer.shift()
            return PubSub.publish(live, item)
          }),
        ),
        Effect.forkScoped,
      )

      const resolveScopes = (scopes: ReadonlyArray<string>, userId: string | null) =>
        Effect.gen(function* () {
          const keys = scopes.filter((s) => s.startsWith("project:")).map((s) => s.slice(8))
          const projectIds = keys.length === 0 ? [] : yield* reads.listProjectIdsByKeys(keys)
          return {
            workspace: scopes.includes("workspace"),
            userId,
            inbox: scopes.includes("inbox"),
            projectIds: new Set<string>(projectIds),
            entityIds: new Set(
              scopes
                .filter((s) => s.startsWith("entity:") || s.startsWith("channel:"))
                .map((s) => s.slice(s.indexOf(":") + 1)),
            ),
          } satisfies Subscription
        })

      /**
       * Notifications are already restricted to their recipient by `inScope`. Invite changes go only
       * to those who may manage invites. A deletion goes to those who could read the entity before
       * it was deleted.
       */
      const visible = (event: DomainEvent) =>
        event._tag === "NotificationChanged" || event._tag === "ReadStateChanged"
          ? Effect.succeed(true)
          : event._tag === "InvitesChanged"
            ? authz.requireCapability("invites.manage").pipe(
                Effect.as(true),
                Effect.orElseSucceed(() => false),
              )
            : "channelId" in event
              ? authz.can("channel.read", event.channelId)
              : event.entityId === null
                ? Effect.succeed(true)
                : "kind" in event && deletionKinds[event.kind] === true
                  ? authz.couldRead(event.entityId)
                  : authz.can("entity.read", event.entityId)

      const deliver = (subscription: Subscription) => (item: Sequenced) =>
        inScope(subscription, item.event)
          ? Effect.map(visible(item.event), (ok) =>
              ok ? [{ _tag: "Event" as const, seq: item.seq, event: item.event }] : [],
            )
          : Effect.succeed([])

      return Realtime.of({
        subscribe: (input) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const userId = actorUserId(yield* CurrentActor)
              const subscription = yield* resolveScopes(input.scopes, userId)
              const queue = yield* PubSub.subscribe(live)
              const resume = input.resume
              const oldest = buffer[0]?.seq ?? seq + 1
              const canReplay =
                resume !== undefined &&
                resume.connectionId === bootId &&
                resume.lastSeq >= oldest - 1
              const replayed = canReplay ? buffer.filter((item) => item.seq > resume.lastSeq) : []
              const lastReplayed = replayed.at(-1)?.seq ?? (canReplay ? resume.lastSeq : seq)
              const hello = Stream.make({ _tag: "Hello" as const, connectionId: bootId })
              const head =
                resume === undefined || canReplay
                  ? Stream.empty
                  : Stream.make({ _tag: "Resync" as const, reason: "missed events" })
              const replay = Stream.fromIterable(replayed).pipe(
                Stream.mapEffect(deliver(subscription)),
                Stream.flatMap(Stream.fromIterable),
              )
              const tail = Stream.fromSubscription(queue).pipe(
                Stream.filter((item) => item.seq > lastReplayed),
                Stream.mapEffect(deliver(subscription)),
                Stream.flatMap(Stream.fromIterable),
              )
              return Stream.concat(hello, Stream.concat(head, Stream.concat(replay, tail)))
            }),
          ),
      })
    }),
  )
}
