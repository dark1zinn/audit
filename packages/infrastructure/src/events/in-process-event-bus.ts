/**
 * In-process publication of domain events after commit. A second instance would bridge this with
 * Postgres LISTEN/NOTIFY.
 */
import { EventBus } from "@audit/application/shared/event-bus"
import type { DomainEvent } from "@audit/domain/events"
import { Effect, Layer, PubSub, Stream } from "effect"

export const inProcessEventBusLayer = Layer.effect(
  EventBus,
  Effect.gen(function* () {
    const pubsub = yield* Effect.acquireRelease(PubSub.sliding<DomainEvent>(4096), PubSub.shutdown)
    return EventBus.of({
      publish: (events) => PubSub.publishAll(pubsub, events).pipe(Effect.asVoid),
      subscribe: Effect.map(PubSub.subscribe(pubsub), Stream.fromSubscription),
    })
  }),
)
