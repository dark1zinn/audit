/**
 * Realtime co-editing for docs: a Hocuspocus instance on Bun's native WebSockets at `/collab`.
 *
 * Hocuspocus is driven through `handleConnection` on a thin socket adapter over `ServerWebSocket`
 * (not `Hocuspocus.Server`, which binds node:http). Documents are named `doc:<docId>`. Viewers and
 * commenters connect read-only; editors and managers read-write. Stores run `saveDocContent` as the
 * last editing user. Restores are pushed into live documents from the EventBus.
 */
import type { PersistencePorts } from "@audit/application/services"
import { Authz } from "@audit/application/authz"
import { EventBus } from "@audit/application/shared/event-bus"
import type { Secrets } from "@audit/application/shared/secrets"
import { loadDocState, saveDocContent } from "@audit/application/docs/content"
import { DocsReads } from "@audit/application/docs/ports"
import type { LiveEdit } from "@audit/application/docs/live-documents"
import { CurrentActor, type UserActor, UserActor as UserActorSchema } from "@audit/domain/actor"
import { CHANGES_NOT_SAVED } from "@audit/contracts/collab"
import { type DomainEvent, DocChanged } from "@audit/domain/events"
import type { DocId, UserId } from "@audit/domain/ids"
import {
  Hocuspocus,
  type beforeSyncPayload,
  type onAuthenticatePayload,
  type onLoadDocumentPayload,
  type onStoreDocumentPayload,
  type WebSocketLike,
} from "@hocuspocus/server"
import type { ServerWebSocket } from "bun"
import { Cause, Effect, Exit, Fiber, type ManagedRuntime, Schema, Stream } from "effect"
import * as Y from "yjs"
import { Sessions } from "@audit/application/identity/sessions"
import { isAccessChange } from "@audit/application/realtime/access-changes"
import { type SocketTracker, recheckSession, resolveSession } from "../realtime/socket-tracker.ts"

const DOC_NAME = /^doc:([0-9a-f-]{36})$/
/** Field name used by the Tiptap collaboration extension (see `@audit/editor/ydoc`). */
const FIELD = "default"

/** The part of Hocuspocus' ClientConnection used here (not exported by the package). */
interface SocketConnection {
  handleMessage(data: Uint8Array): void
  handleClose(event: { code: number; reason: string }): void
}

export interface CollabSocketData {
  readonly kind: "collab"
  readonly request: Request
  connection?: SocketConnection | undefined
  /** Access granted per doc at authentication. `true` means read-only. */
  readonly grants: Map<DocId, boolean>
  /** Set by `open`: lets the tracker close this socket. */
  ws?: ServerWebSocket<CollabSocketData> | undefined
  /** Removes this socket from the access sweep. Set once authenticated. */
  untrack?: (() => void) | undefined
  /** The user who authenticated this socket. */
  userId?: UserId | undefined
  closed?: boolean
}

/** `Db` remains while `saveDocContent` reaches projects' `assertWritable`, not yet behind a port. */
export type CollabServices = Authz | EventBus | Secrets | Sessions | PersistencePorts

export interface CollabOptions {
  readonly runtime: ManagedRuntime.ManagedRuntime<CollabServices, unknown>
  readonly tracker: SocketTracker
  readonly debounce?: number
  readonly maxDebounce?: number
}

export interface Collab {
  /** Upgrades `/collab` websocket requests. Returns false for any other request. */
  handleUpgrade(request: Request, server: Bun.Server<unknown>): boolean
  readonly open: (ws: ServerWebSocket<CollabSocketData>) => void
  readonly message: (ws: ServerWebSocket<CollabSocketData>, message: string | Buffer) => void
  readonly close: (ws: ServerWebSocket<CollabSocketData>, code: number, reason: string) => void
  /** Subscribes to restore events. Resolves once the subscription is live. */
  start(): Promise<void>
  /** Closes sockets, flushes pending stores, waits for them to land. */
  shutdown(timeoutMs?: number): Promise<void>
  readonly documentsCount: () => number
  /** True while a session holds the doc in memory. */
  readonly isOpen: (docId: DocId) => boolean
  /**
   * Applies `edit` (link attribute updates) to an open doc, so concurrent typing merges, then
   * saves it as `actor`. Does nothing when the doc is not open.
   */
  readonly updateLinks: (docId: DocId, edit: LiveEdit, actor: UserActor) => Promise<void>
}

/** Errors that mean this user's edits can never be saved, so retrying the store cannot help. */
const REFUSAL_TAGS: Record<string, true> = {
  Unauthorized: true,
  Forbidden: true,
  NotFound: true,
  ValidationError: true,
}
const tagOf = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && "_tag" in error && typeof error._tag === "string"
    ? error._tag
    : undefined
const isRefusal = (error: unknown): boolean => REFUSAL_TAGS[tagOf(error) ?? ""] === true

const rejected = (reason: string): Error => Object.assign(new Error(reason), { reason })

/** Yjs sync message announcing a client's state vector (y-protocols `messageYjsSyncStep1`). */
const SYNC_STEP_1 = 0

/**
 * Whether a client's state vector shares no history with the document: both hold edits, but from
 * disjoint sets of Yjs clients. That client holds a copy from before the doc's state was rebuilt
 * (compaction) and merging it would duplicate the whole text. A client that ever synced with the
 * current state has its creator's id; a new one has an empty vector.
 */
const foreignHistory = (clientVector: Uint8Array, document: Y.Doc): boolean => {
  const client = Y.decodeStateVector(clientVector)
  const server = Y.decodeStateVector(Y.encodeStateVector(document))
  if (client.size === 0 || server.size === 0) return false
  for (const id of client.keys()) if (server.has(id)) return false
  return true
}

/** The doc id in a `doc:<uuid>` document name. */
const docIdOf = (documentName: string): DocId => {
  const match = DOC_NAME.exec(documentName)
  if (!match) throw rejected("bad-document-name")
  return match[1] as DocId
}

/** The user who authenticated this connection; set by `onAuthenticate`. */
const actorOf = (context: unknown): UserActor => {
  const actor: unknown =
    typeof context === "object" && context !== null && "actor" in context
      ? context.actor
      : undefined
  if (Schema.is(UserActorSchema)(actor)) return actor
  throw rejected("unauthenticated")
}

/** Adapts one native socket to the surface Hocuspocus needs. */
const socketOf = (ws: ServerWebSocket<CollabSocketData>): WebSocketLike => ({
  get readyState() {
    return ws.readyState
  },
  send: (data) => {
    ws.send(data as string | Uint8Array)
  },
  close: (code, reason) => {
    ws.close(code, reason)
  },
})

/**
 * What the user may do on a doc now. `null` when they may not see it or it is deleted (`roleOn`
 * ignores deletion). Archived projects are read-only.
 */
const docAccess = (userId: UserId, docId: DocId) =>
  Effect.gen(function* () {
    const authz = yield* Authz
    const role = yield* authz.roleOn(userId, docId)
    if (role === null) return null
    const reads = yield* DocsReads
    if ((yield* reads.findDoc(docId)) === undefined) return null
    const archived = (yield* reads.findDocProjectStatus(docId)) === "archived"
    return { readOnly: archived || !(role === "editor" || role === "manager") }
  })

/** Replaces the live fragment with the restored state, so the change converges through Yjs. */
const replaceFragment = (live: Y.Doc, restored: Uint8Array) => {
  const fresh = new Y.Doc()
  Y.applyUpdate(fresh, restored)
  const target = live.getXmlFragment(FIELD)
  target.delete(0, target.length)
  target.insert(
    0,
    fresh
      .getXmlFragment(FIELD)
      .toArray()
      .flatMap((node) => (node instanceof Y.XmlHook ? [] : [node.clone()])),
  )
}

/**
 * The access changes that can change a collab socket's session or doc grants: board and channel
 * changes never touch docs.
 */
const docAccessChange = (event: DomainEvent): boolean =>
  isAccessChange(event) && event._tag !== "BoardChanged" && event._tag !== "ChannelChanged"

export const createCollab = (options: CollabOptions): Collab => {
  const { runtime, tracker } = options
  const pendingStores = new Set<Promise<void>>()
  // Documents whose latest store was refused. Hocuspocus keeps a document whose store failed, so
  // shutdown unloads these itself once they have no sockets left.
  const refusedDocs = new Set<DocId>()
  /** Every open collab socket, so the sockets of a doc whose edits were refused can be closed. */
  const sockets = new Set<CollabSocketData>()
  const socketsByRequest = new WeakMap<Request, CollabSocketData>()

  /** Re-checks a socket's session and every doc grant. Any mismatch means the socket must close. */
  const socketStillAllowed = async (socket: CollabSocketData) => {
    const session = await recheckSession(runtime, socket.request.headers)
    if (session._tag === "None" || session.value.twoFactorRequired) return false
    for (const [docId, readOnly] of socket.grants) {
      const access = await runtime.runPromise(docAccess(session.value.actor.userId, docId))
      if (access === null || access.readOnly !== readOnly) return false
    }
    return true
  }

  const hocuspocus = new Hocuspocus({
    debounce: options.debounce ?? 2_000,
    maxDebounce: options.maxDebounce ?? 10_000,

    async onAuthenticate(data: onAuthenticatePayload) {
      const docId = docIdOf(data.documentName)
      const session = await resolveSession(runtime, data.requestHeaders)
      if (session._tag === "None") throw rejected("unauthenticated")
      // Two-factor sessions are not complete until the second factor is verified.
      if (session.value.twoFactorRequired) throw rejected("two-factor-required")
      const { actor } = session.value

      const access = await runtime.runPromise(docAccess(actor.userId, docId))
      if (access === null) throw rejected("forbidden")
      // Viewers and commenters receive updates, but their Sync writes are discarded.
      data.connectionConfig.readOnly = access.readOnly

      const socket = socketsByRequest.get(data.request)
      if (socket !== undefined && socket.closed !== true) {
        socket.grants.set(docId, access.readOnly)
        socket.userId = actor.userId
        socket.untrack ??= tracker.track({
          userId: actor.userId,
          close: (code, reason) => socket.ws?.close(code, reason),
          stillAllowed: () => socketStillAllowed(socket),
          recheckOn: docAccessChange,
        })
      }
      return { actor }
    },

    async onLoadDocument(data: onLoadDocumentPayload) {
      const state = await runtime.runPromise(loadDocState(docIdOf(data.documentName)))
      // Returning a Uint8Array makes Hocuspocus apply it to the in-memory document.
      return state.ydoc ?? undefined
    },

    async beforeSync(data: beforeSyncPayload) {
      if (data.type !== SYNC_STEP_1 || !foreignHistory(data.payload, data.document)) return
      // The client must drop its copy and reload; the close code tells it its changes were not
      // saved. Throwing stops Hocuspocus from applying anything this client sends next.
      socketsByRequest.get(data.connection.request)?.ws?.close(CHANGES_NOT_SAVED, "stale-document")
      throw rejected("stale-document")
    },

    async onStoreDocument(data: onStoreDocumentPayload) {
      const docId = docIdOf(data.documentName)
      const state = Y.encodeStateAsUpdate(data.document)
      // The last editor saves. If they may no longer write the doc, another editor still
      // connected saves instead, so one person losing access does not discard everyone's edits.
      const editors = new Map<UserId, UserActor>()
      for (const context of [
        data.lastContext,
        ...data.document
          .getConnections()
          .filter((connection) => !connection.readOnly)
          .map((connection) => connection.context),
      ]) {
        const actor = actorOf(context)
        if (!editors.has(actor.userId)) editors.set(actor.userId, actor)
      }
      const closeSockets = (userId: UserId | undefined) => {
        for (const socket of sockets) {
          if (!socket.grants.has(docId)) continue
          if (userId !== undefined && socket.userId !== userId) continue
          socket.ws?.close(CHANGES_NOT_SAVED, "changes-not-saved")
        }
      }
      const save = async () => {
        for (const actor of editors.values()) {
          const exit = await runtime.runPromiseExit(
            Effect.provideService(
              saveDocContent.execute({ docId, ydocState: state }),
              CurrentActor,
              actor,
            ),
          )
          if (Exit.isSuccess(exit)) {
            refusedDocs.delete(docId)
            return
          }
          const error = Cause.squash(exit.cause)
          // Transient failures keep the document in memory so the next store retries it.
          if (!isRefusal(error)) throw error
          // Invalid content is refused whoever saves it.
          if (tagOf(error) === "ValidationError") break
          // This user may no longer write the doc: only their sockets are told so.
          closeSockets(actor.userId)
        }
        // These edits can never be saved. Closing the sockets with a dedicated code tells the
        // clients, and the document unloads once its last socket has closed.
        refusedDocs.add(docId)
        closeSockets(undefined)
        throw new Error(`edits to ${docId} were refused and not saved`)
      }
      const store = save()
      pendingStores.add(store)
      try {
        await store
      } finally {
        pendingStores.delete(store)
      }
    },
  })

  /** Pushes a restored doc into a live session. Unloaded docs load the restored state on connect. */
  const applyRestored = async (docId: DocId, actor: UserActor) => {
    const name = `doc:${docId}`
    if (!hocuspocus.documents.has(name)) return
    const state = await runtime.runPromise(loadDocState(docId))
    if (state.ydoc === null) return
    const restored = state.ydoc
    const connection = await hocuspocus.openDirectConnection(name, { actor })
    try {
      await connection.transact((live) => replaceFragment(live, restored))
    } finally {
      await connection.disconnect()
    }
  }

  const applyLinks = async (docId: DocId, edit: LiveEdit, actor: UserActor) => {
    const name = `doc:${docId}`
    if (!hocuspocus.documents.has(name)) return
    const connection = await hocuspocus.openDirectConnection(name, { actor })
    try {
      await connection.transact(edit)
    } finally {
      await connection.disconnect()
    }
  }

  const isRestored = (event: unknown): event is typeof DocChanged.Type =>
    Schema.is(DocChanged)(event) && (event.kind === "restored" || event.kind === "repaired")

  const watchRestores = (ready: PromiseWithResolvers<void>) =>
    Effect.gen(function* () {
      const bus = yield* EventBus
      const authz = yield* Authz
      const events = yield* bus.subscribe
      ready.resolve()
      yield* events.pipe(
        Stream.filter(isRestored),
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            const userId = event.actorId as UserId | null
            if (userId === null) return
            const role = yield* authz.workspaceRole(userId)
            if (role === null) return
            yield* Effect.promise(() => applyRestored(event.docId, { _tag: "user", userId, role }))
          }).pipe(
            Effect.catchCause((cause) => Effect.logError("collab restore sync failed", cause)),
          ),
        ),
      )
    }).pipe(Effect.scoped)

  let restoreFiber: Fiber.Fiber<void, unknown> | undefined

  return {
    handleUpgrade(request, server) {
      if (new URL(request.url).pathname !== "/collab") return false
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return false
      const data: CollabSocketData = { kind: "collab", request, grants: new Map() }
      socketsByRequest.set(request, data)
      return server.upgrade(request, { data })
    },

    open(ws) {
      ws.data.ws = ws
      sockets.add(ws.data)
      ws.data.connection = hocuspocus.handleConnection(
        socketOf(ws),
        ws.data.request,
      ) as SocketConnection
    },

    message(ws, data) {
      if (typeof data === "string") return
      ws.data.connection?.handleMessage(new Uint8Array(data))
    },

    close(ws, code, reason) {
      ws.data.closed = true
      sockets.delete(ws.data)
      ws.data.untrack?.()
      ws.data.untrack = undefined
      ws.data.connection?.handleClose({ code, reason })
      ws.data.connection = undefined
    },

    async start() {
      const ready = Promise.withResolvers<void>()
      restoreFiber = runtime.runFork(watchRestores(ready))
      await ready.promise
    },

    async shutdown(timeoutMs = 10_000) {
      if (restoreFiber !== undefined) {
        await runtime.runPromise(Fiber.interrupt(restoreFiber))
        restoreFiber = undefined
      }
      hocuspocus.closeConnections()
      hocuspocus.flushPendingStores()
      const deadline = Date.now() + timeoutMs
      while (hocuspocus.getDocumentsCount() > 0 || pendingStores.size > 0) {
        if (Date.now() > deadline) throw new Error("collab shutdown timed out")
        await Promise.allSettled(pendingStores)
        for (const docId of refusedDocs) {
          const document = hocuspocus.documents.get(`doc:${docId}`)
          if (document !== undefined) await hocuspocus.unloadDocument(document)
        }
        await Bun.sleep(25)
      }
    },

    documentsCount: () => hocuspocus.getDocumentsCount(),
    isOpen: (docId) => hocuspocus.documents.has(`doc:${docId}`),
    updateLinks: applyLinks,
  }
}
