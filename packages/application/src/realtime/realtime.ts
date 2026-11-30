/**
 * Realtime fan-out over `/rpc`. Every committed domain event gets a server-wide sequence number and
 * stays in a five-minute replay buffer; subscribers get the events in their scopes that they may
 * see, checked per event, and replay missed events after a reconnect. A subscription ends with
 * `Unauthorized` once an access change leaves the subscriber unable to read one of its scopes; the
 * client reconnects with the scopes it still shows.
 */
import { Authz } from "../authz.ts"
import { EventBus } from "../shared/event-bus.ts"
import { IdGenerator } from "../shared/ids.ts"
import { isAccessChange } from "./access-changes.ts"
import { CurrentActor, actorUserId } from "@audit/domain/actor"
import { Unauthorized } from "@audit/domain/errors"
import type { DomainEvent } from "@audit/domain/events"
import type { EntityId, UserId } from "@audit/domain/ids"
import type { ResourceAction } from "@audit/domain/permissions"
import type { Hello, RealtimeMessage, SubscribeInput } from "@audit/domain/realtime"
import { Context, Effect, Layer, PubSub, Stream } from "effect"
import { RealtimeReads } from "./ports.ts"

const BUFFER_MS = 5 * 60_000

interface Sequenced {
  readonly seq: number
  readonly at: number
  readonly event: DomainEvent
}

/** Whether a subscriber may see an event, once it is in their scopes. */
type Readers = (userId: UserId | null) => Effect.Effect<boolean, never, CurrentActor>

const everyone: Readers = () => Effect.succeed(true)

/** A live event with its readers check, shared by every subscriber it reaches. */
interface Live extends Sequenced {
  readonly readers: Readers
}

/** Events about the workspace itself go to every `workspace` subscriber. */
const workspaceEvents: Partial<Record<DomainEvent["_tag"], true>> = {
  MembersChanged: true,
  DocChanged: true,
  InvitesChanged: true,
  TeamsChanged: true,
  WorkspaceUpdated: true,
  ProfileUpdated: true,
  TagsChanged: true,
}

/** Event kinds announcing a soft deletion, after which `entity.read` fails for everyone. */
const deletionKinds: Partial<Record<string, true>> = { deleted: true, comment_deleted: true }

/**
 * Doc kinds about a doc's content, versions and comments. `edited` comes with every collaborative
 * save, and only someone with the doc open needs them, so they go to `entity:<docId>` subscribers
 * only, not to the whole workspace or project.
 */
const docContentKinds: Partial<Record<string, true>> = {
  edited: true,
  repaired: true,
  version_created: true,
  version_restored: true,
  comment_created: true,
  comment_updated: true,
  comment_deleted: true,
}

interface Subscription {
  readonly workspace: boolean
  /** The subscriber's user id, used for `inbox` routing. */
  readonly userId: UserId | null
  readonly inbox: boolean
  readonly projectIds: ReadonlySet<string>
  readonly entityIds: ReadonlySet<string>
}

const inScope = (subscription: Subscription, event: DomainEvent): boolean => {
  // Notifications and per-user read state go only to their recipient, whichever scopes they hold.
  if (
    event._tag === "NotificationChanged" ||
    event._tag === "ReadStateChanged" ||
    event._tag === "PreferencesChanged"
  ) {
    return subscription.inbox && subscription.userId === event.userId
  }
  if (event._tag === "DocChanged") {
    // `entityId` is the comment for comment kinds; `entity:<docId>` subscribers get them all.
    if (subscription.entityIds.has(event.docId)) return true
    if (docContentKinds[event.kind] === true) return false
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
  ) => Stream.Stream<Hello | RealtimeMessage, Unauthorized, CurrentActor>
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
      const live = yield* Effect.acquireRelease(PubSub.unbounded<Live>(), PubSub.shutdown)
      let seq = 0

      const inviteManagers: Readers = () =>
        authz.requireCapability("invites.manage").pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        )

      /**
       * Who may see an event. Notifications are already restricted to their recipient by `inScope`.
       * Invite changes go only to those who may manage invites. A deletion goes to those who could
       * read the entity before it was deleted. Built once per live event, so its subscribers share
       * the lookups; a replay builds a fresh one, since access may have changed since.
       */
      const readersFor = (event: DomainEvent): Effect.Effect<Readers> =>
        event._tag === "NotificationChanged" ||
        event._tag === "ReadStateChanged" ||
        event._tag === "PreferencesChanged"
          ? Effect.succeed(everyone)
          : event._tag === "InvitesChanged"
            ? Effect.succeed(inviteManagers)
            : "channelId" in event
              ? authz.readersOf("channel.read", event.channelId, { includeDeleted: false })
              : event.entityId === null
                ? Effect.succeed(everyone)
                : authz.readersOf("entity.read", event.entityId, {
                    includeDeleted: "kind" in event && deletionKinds[event.kind] === true,
                  })

      const events = yield* bus.subscribe
      yield* events.pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            const now = Date.now()
            const item = { seq: ++seq, at: now, event }
            buffer.push(item)
            while (buffer.length > 0 && buffer[0]!.at < now - BUFFER_MS) buffer.shift()
            const readers = yield* readersFor(event)
            return yield* PubSub.publish(live, { ...item, readers })
          }),
        ),
        Effect.forkScoped,
      )

      const resolveScopes = (scopes: ReadonlyArray<string>, userId: UserId | null) =>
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

      const deliver = (subscription: Subscription) => (item: Sequenced, readers: Readers) =>
        inScope(subscription, item.event)
          ? Effect.map(readers(subscription.userId), (ok) =>
              ok ? [{ _tag: "Event" as const, seq: item.seq, event: item.event }] : [],
            )
          : Effect.succeed([])

      /**
       * Fails with `Unauthorized` when the subscriber can no longer read a scope the access change
       * `event` can affect: a channel change only its own channel, anything else every scope.
       */
      const recheckScopes = (
        scopes: ReadonlyArray<string>,
        subscription: Subscription,
        event: DomainEvent,
      ) =>
        Effect.gen(function* () {
          const checks: Array<readonly [ResourceAction, string]> = [...subscription.projectIds].map(
            (id) => ["project.read", id] as const,
          )
          for (const scope of scopes) {
            if (scope.startsWith("entity:")) checks.push(["entity.read", scope.slice(7)])
            if (scope.startsWith("channel:")) checks.push(["channel.read", scope.slice(8)])
          }
          for (const [action, id] of checks) {
            if (event._tag === "ChannelChanged" && id !== event.channelId) continue
            if (!(yield* authz.can(action, id as EntityId))) {
              return yield* new Unauthorized({ message: "Access to a subscribed scope changed" })
            }
          }
        })

      return Realtime.of({
        subscribe: (input) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const userId = actorUserId(yield* CurrentActor)
              // Subscribed first, so a revocation that commits while this one starts is not missed.
              const changes = yield* bus.subscribe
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
                Stream.mapEffect((item) =>
                  Effect.flatMap(readersFor(item.event), (readers) =>
                    deliver(subscription)(item, readers),
                  ),
                ),
                Stream.flatMap(Stream.fromIterable),
              )
              const tail = Stream.fromSubscription(queue).pipe(
                Stream.filter((item) => item.seq > lastReplayed),
                Stream.mapEffect((item) => deliver(subscription)(item, item.readers)),
                Stream.flatMap(Stream.fromIterable),
              )
              const revoked = changes.pipe(
                Stream.filter(
                  (event) =>
                    (event._tag === "MembersChanged" && event.userId === userId) ||
                    isAccessChange(event),
                ),
                Stream.mapEffect((event) => recheckScopes(input.scopes, subscription, event)),
                Stream.drain,
              )
              return Stream.concat(hello, Stream.concat(head, Stream.concat(replay, tail))).pipe(
                Stream.merge(revoked),
              )
            }),
          ),
      })
    }),
  )
}
