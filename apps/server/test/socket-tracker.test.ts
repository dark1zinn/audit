import { afterEach, describe, expect, test } from "bun:test"
import { EventBus } from "@audit/application/shared/event-bus"
import { inProcessEventBusLayer } from "@audit/infrastructure/events/in-process-event-bus"
import type { DomainEvent } from "@audit/domain/events"
import type { ChannelId, ProjectId, UserId } from "@audit/domain/ids"
import { Effect, ManagedRuntime } from "effect"
import type { CollabServices } from "../src/presentation/collab/collab.ts"
import {
  CLOSE_ACCESS_CHANGED,
  createSocketTracker,
  type SocketTracker,
  type TrackedSocket,
} from "../src/presentation/realtime/socket-tracker.ts"

// The tracker only uses the event bus, so the runtime is built from the bus layer alone.
const runtime = ManagedRuntime.make(
  inProcessEventBusLayer,
) as unknown as ManagedRuntime.ManagedRuntime<CollabServices, unknown>

const USER_A = "00000000-0000-4000-8000-00000000000a" as UserId
const USER_B = "00000000-0000-4000-8000-00000000000b" as UserId
const USER_C = "00000000-0000-4000-8000-00000000000c" as UserId
const USER_D = "00000000-0000-4000-8000-00000000000d" as UserId

const trackers: SocketTracker[] = []

afterEach(async () => {
  for (const tracker of trackers.splice(0)) await tracker.stop()
})

const startTracker = async (sweepMs?: number) => {
  const tracker = createSocketTracker(runtime, sweepMs)
  trackers.push(tracker)
  await tracker.start()
  return tracker
}

const fakeSocket = (
  userId: UserId,
  stillAllowed: () => Promise<boolean>,
  recheckOn: (event: DomainEvent) => boolean = () => true,
) => {
  const closes: Array<{ code: number; reason: string }> = []
  const socket: TrackedSocket = {
    userId,
    close: (code, reason) => {
      closes.push({ code, reason })
    },
    stillAllowed,
    recheckOn,
  }
  return { socket, closes }
}

const publish = (event: DomainEvent) =>
  runtime.runPromise(
    Effect.gen(function* () {
      const bus = yield* EventBus
      yield* bus.publish([event])
    }),
  )

const membersChanged = (userId: UserId): DomainEvent => ({
  _tag: "MembersChanged",
  entityId: null,
  projectId: null,
  actorId: null,
  version: null,
  userId,
})

const workspaceUpdated: DomainEvent = {
  _tag: "WorkspaceUpdated",
  entityId: null,
  projectId: null,
  actorId: null,
  version: null,
}

const teamsChanged = (kind: "updated" | "membership_changed"): DomainEvent => ({
  _tag: "TeamsChanged",
  kind,
  entityId: null,
  projectId: null,
  actorId: null,
  version: null,
})

const PROJECT = "00000000-0000-4000-8000-0000000000f1" as ProjectId

const projectChanged = (kind: "updated" | "access_changed"): DomainEvent => ({
  _tag: "ProjectChanged",
  kind,
  entityId: PROJECT,
  projectId: PROJECT,
  actorId: null,
  version: null,
  key: "P",
  visibility: "workspace",
})

/**
 * Event delivery runs on the bus's fiber and the tracker exposes no completion signal, so the test
 * polls for the observable effect (the close call). The sweep test relies on real interval timing.
 */
const eventually = async (check: () => boolean) => {
  for (let i = 0; i < 400 && !check(); i++) await Bun.sleep(5)
}

describe("socket tracker", () => {
  test("a membership change closes that user's sockets and no others", async () => {
    const tracker = await startTracker()
    const changed = fakeSocket(USER_A, async () => true)
    const other = fakeSocket(USER_B, async () => true)
    tracker.track(changed.socket)
    tracker.track(other.socket)

    await publish(membersChanged(USER_A))
    await eventually(() => changed.closes.length > 0)

    expect(changed.closes).toEqual([{ code: CLOSE_ACCESS_CHANGED, reason: "access changed" }])
    expect(other.closes).toEqual([])
  })

  test("an access event re-checks every socket and closes only the disallowed ones", async () => {
    const tracker = await startTracker()
    const allowed = fakeSocket(USER_A, async () => true)
    const revoked = fakeSocket(USER_B, async () => false)
    const failing = fakeSocket(USER_C, async () => {
      throw new Error("session lookup failed")
    })
    tracker.track(allowed.socket)
    tracker.track(revoked.socket)
    tracker.track(failing.socket)

    await publish(workspaceUpdated)
    await eventually(() => revoked.closes.length > 0 && failing.closes.length > 0)

    expect(revoked.closes).toHaveLength(1)
    expect(failing.closes).toHaveLength(1)
    expect(allowed.closes).toEqual([])
  })

  test("team and channel membership changes re-check sockets; other channel changes do not", async () => {
    const tracker = await startTracker()
    const channelId = "00000000-0000-4000-8000-0000000000c1" as ChannelId
    const channelChanged = (kind: "updated" | "membership_changed"): DomainEvent => ({
      _tag: "ChannelChanged",
      entityId: channelId,
      projectId: null,
      actorId: null,
      version: null,
      channelId,
      kind,
    })
    let allowedChecks = 0
    const allowed = fakeSocket(USER_A, async () => {
      allowedChecks += 1
      return true
    })
    const teamMember = fakeSocket(USER_B, async () => false)
    tracker.track(allowed.socket)
    tracker.track(teamMember.socket)

    await publish(channelChanged("updated"))
    await publish(teamsChanged("updated"))
    await publish(teamsChanged("membership_changed"))
    await eventually(() => teamMember.closes.length > 0)

    const channelMember = fakeSocket(USER_C, async () => false)
    tracker.track(channelMember.socket)
    await publish(channelChanged("membership_changed"))
    await eventually(() => channelMember.closes.length > 0)

    expect(teamMember.closes).toHaveLength(1)
    expect(channelMember.closes).toHaveLength(1)
    // Events are handled in order and each re-check calls every socket at once, so by now the
    // allowed socket was checked for the team and the membership change, not for the renames.
    expect(allowedChecks).toBe(2)
    expect(allowed.closes).toEqual([])
  })

  test("renames re-check no socket, and an access change only the sockets it can affect", async () => {
    const tracker = await startTracker()
    let docChecks = 0
    let sessionChecks = 0
    const docSocket = fakeSocket(
      USER_A,
      async () => {
        docChecks += 1
        return true
      },
      (event) => event._tag === "ProjectChanged",
    )
    const sessionSocket = fakeSocket(
      USER_B,
      async () => {
        sessionChecks += 1
        return true
      },
      (event) => event._tag === "WorkspaceUpdated",
    )
    // Closed by the last event only: once it is closed, every event before it was handled.
    const sentinel = fakeSocket(
      USER_C,
      async () => false,
      (event) => event._tag === "WorkspaceUpdated",
    )
    tracker.track(docSocket.socket)
    tracker.track(sessionSocket.socket)
    tracker.track(sentinel.socket)

    await publish(projectChanged("updated"))
    await publish(projectChanged("access_changed"))
    await publish(workspaceUpdated)
    await eventually(() => sentinel.closes.length > 0)

    expect(docChecks).toBe(1)
    expect(sessionChecks).toBe(1)
  })

  test("an untracked socket is not closed by a later membership change", async () => {
    const tracker = await startTracker()
    const untracked = fakeSocket(USER_A, async () => true)
    const trailing = fakeSocket(USER_D, async () => true)
    const untrack = tracker.track(untracked.socket)
    tracker.track(trailing.socket)
    untrack()

    await publish(membersChanged(USER_A))
    await publish(membersChanged(USER_D))
    await eventually(() => trailing.closes.length > 0)

    expect(trailing.closes).toHaveLength(1)
    expect(untracked.closes).toEqual([])
  })

  test("the periodic sweep closes a socket whose session has ended", async () => {
    const tracker = await startTracker(10)
    const ended = fakeSocket(USER_A, async () => false)
    tracker.track(ended.socket)

    await eventually(() => ended.closes.length > 0)

    expect(ended.closes).toEqual([{ code: CLOSE_ACCESS_CHANGED, reason: "access changed" }])
  })
})
