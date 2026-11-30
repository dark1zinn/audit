/**
 * Source mode against the real collab server: one person edits the doc's Markdown through
 * `SourceSync` while another types in live preview (Yjs text edits, as the editor makes them), at
 * the same time and sometimes in the same block. Both copies converge, nobody's edit is lost or
 * doubled, and the server stores the result.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import { ChangeSet, Text } from "@codemirror/state"
import { createDoc } from "@audit/application/docs/commands"
import { saveDocContent } from "@audit/application/docs/content"
import { WORKSPACE_SPACE_ID } from "@audit/domain/docs/schema"
import type { DocId, EntityId } from "@audit/domain/ids"
import { fromSource, toSource } from "@audit/editor/source"
import { SourceSync } from "@audit/editor/source-sync"
import { FIELD, jsonToState, ydocToJson } from "@audit/editor/ydoc"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, type Person, PASSWORD, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider"
import * as Y from "yjs"
import { type RunningServer, startServer } from "../src/main.ts"

const TIMEOUT = 60_000

let db: TestDatabase
let running: RunningServer
let origin: string
let wsUrl: string
let owner: Person
let editor: Person
const cleanup: Array<() => void> = []

const freePort = (): number => {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() })
  const port = probe.port ?? 0
  probe.stop(true)
  return port
}

const signIn = async (email: string): Promise<string> => {
  const response = await fetch(`${origin}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ email, password: PASSWORD }),
  })
  expect(response.status).toBe(200)
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ")
}

/** A synced Hocuspocus client for `docId`, signed in with `cookie`. */
const connect = async (cookie: string, docId: DocId): Promise<Y.Doc> => {
  const document = new Y.Doc()
  const socket = new HocuspocusProviderWebsocket({
    url: wsUrl,
    WebSocketPolyfill: class extends WebSocket {
      constructor(address: string | URL) {
        super(address, { headers: { cookie } })
      }
    },
  })
  const provider = new HocuspocusProvider({
    websocketProvider: socket,
    name: `doc:${docId}`,
    document,
  })
  provider.attach()
  const { promise, resolve } = Promise.withResolvers<void>()
  provider.on("synced", () => resolve())
  cleanup.push(() => {
    provider.destroy()
    socket.destroy()
  })
  await promise
  return document
}

const waitFor = async (check: () => boolean | Promise<boolean>, label: string) => {
  const deadline = Date.now() + 30_000
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await Bun.sleep(25)
  }
}

/** A deterministic pseudo-random sequence, so a failure replays. */
const random = (seed: number) => () => {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
  return seed / 2_147_483_648
}

beforeAll(async () => {
  db = await makeTestDatabase()
  const port = freePort()
  origin = `http://localhost:${port}`
  wsUrl = `ws://localhost:${port}/collab`
  running = await startServer({ ...db.config, port, url: new URL(origin) })
  owner = await setupWorkspace(db)
  editor = await addPerson(db, owner, "Edna", "member")
}, 60_000)

afterAll(async () => {
  for (const close of cleanup) close()
  await running?.stop()
  await db?.drop()
})

const SEED = [
  "# Plan ^h1",
  "",
  "Alpha ^p1",
  "",
  "Beta ^p2",
  "",
  "- one ^l1",
  "- two ^l2",
  "",
  "Gamma ^p3",
  "",
].join("\n")

test(
  "a source-mode editor and a live-preview editor converge through the collab server",
  async () => {
    const created = await runAs(
      db,
      owner.actor,
    )(createDoc.execute({ parentId: WORKSPACE_SPACE_ID as EntityId, title: "Source mode" }))
    const docId = created.id as DocId
    await db.superuser`insert into access_entries (resource_id, principal_type, principal_id, role, granted_by) values (${docId}, 'user', ${editor.userId}, 'editor', ${owner.userId})`
    await runAs(
      db,
      owner.actor,
    )(saveDocContent.execute({ docId, ydocState: jsonToState(fromSource(SEED).toJSON()) }))

    const sourceDoc = await connect(await signIn(editor.email), docId)
    const liveDoc = await connect(await signIn(owner.email), docId)

    // The source-mode side: a text buffer standing in for CodeMirror.
    let text = Text.empty
    const sync = new SourceSync({
      ydoc: sourceDoc,
      view: {
        text: () => text.toString(),
        applyRemote: (changes) => {
          text = changes.apply(text)
        },
      },
      // Shorter than the app's 2 s so the test stays quick; the rule is the same.
      quietMs: 150,
      maxWaitMs: 1500,
      debounceMs: 20,
    })
    text = Text.of(sync.text.split("\n"))
    const typeInSource = (insert: string, block: number) => {
      // Before the block's ` ^id`, as a person typing at the end of its line would.
      const lines = text.toString().split("\n")
      const candidates = lines
        .map((line, index) => ({ line, index }))
        .filter(({ line }) => / \^[a-z0-9]+$/.test(line))
      const target = candidates[block % candidates.length]
      if (target === undefined) return
      const lineStart = text.line(target.index + 1).from
      const at = lineStart + target.line.lastIndexOf(" ^")
      const changes = ChangeSet.of({ from: at, insert }, text.length)
      text = changes.apply(text)
      sync.local(changes)
    }
    const typeInLive = (insert: string, block: number) =>
      liveDoc.transact(() => {
        const fragment = liveDoc.getXmlFragment(FIELD)
        const paragraphs: Y.XmlText[] = []
        const visit = (node: Y.XmlElement | Y.XmlFragment) => {
          for (const child of node.toArray()) {
            if (child instanceof Y.XmlText && node instanceof Y.XmlElement) {
              if (node.nodeName === "paragraph" || node.nodeName === "heading")
                paragraphs.push(child)
            } else if (child instanceof Y.XmlElement) visit(child)
          }
        }
        visit(fragment)
        if (block % 7 === 6) {
          const paragraph = new Y.XmlElement("paragraph")
          paragraph.insert(0, [new Y.XmlText(insert.trim())])
          fragment.insert(fragment.length, [paragraph])
          return
        }
        paragraphs[block % paragraphs.length]?.insert(0, insert)
      })

    const next = random(42)
    const markers: string[] = []
    for (let round = 0; round < 40; round++) {
      const sourceMarker = `s${round}x`
      const liveMarker = `l${round}x`
      markers.push(sourceMarker, liveMarker)
      // Often the same block on both sides.
      const block = Math.floor(next() * 5)
      typeInSource(` ${sourceMarker}`, block)
      typeInLive(`${liveMarker} `, next() < 0.5 ? block : Math.floor(next() * 5))
      // Real time on purpose: the edits must cross the server's sockets while the other side's
      // are in flight, and the sync's debounce and quiet-block timers run against the real clock.
      await Bun.sleep(Math.floor(next() * 40))
    }

    await waitFor(() => !sync.dirty, "source edits to be written")
    const sameDoc = () =>
      JSON.stringify(ydocToJson(sourceDoc)) === JSON.stringify(ydocToJson(liveDoc))
    await waitFor(sameDoc, "both copies to converge")
    expect(ydocToJson(liveDoc)).toEqual(ydocToJson(sourceDoc))
    // The source text shows the converged doc.
    expect(fromSource(text.toString()).toJSON()).toEqual(
      fromSource(toSource(ydocToJson(liveDoc))).toJSON(),
    )
    const final = toSource(ydocToJson(liveDoc))
    for (const marker of markers) {
      expect(final.split(marker).length - 1).toBe(1)
    }
    // The server stored the converged doc.
    await waitFor(async () => {
      const rows = await db.superuser<
        { content_text: string }[]
      >`select content_text from docs where id = ${docId}`
      const stored = rows[0]?.content_text ?? ""
      return markers.every((marker) => stored.includes(marker))
    }, "the converged doc to be stored")
    sync.destroy()
  },
  TIMEOUT,
)
