import { describe, expect, test } from "bun:test"
import { ChangeSet, Text } from "@codemirror/state"
import * as fc from "fast-check"
import * as Y from "yjs"
import type { Node as ProseMirrorNode } from "@tiptap/pm/model"
import {
  applyBlockOps,
  assignBlockIds,
  type BlockOp,
  diffBlocks,
  fromSource,
  toSource,
  ydocNode,
} from "../src/source.ts"
import { type SourceDraft, SourceSync, textChanges } from "../src/source-sync.ts"
import { FIELD, jsonToYdoc, ydocToJson } from "../src/ydoc.ts"

const blocksOf = (doc: ProseMirrorNode) => {
  const blocks: ProseMirrorNode[] = []
  doc.forEach((child) => blocks.push(child))
  return blocks
}

const diff = (a: string, b: string) => diffBlocks(blocksOf(fromSource(a)), blocksOf(fromSource(b)))

const ydocOf = (markdown: string) => jsonToYdoc(fromSource(markdown).toJSON())

/** Applies `next` to `ydoc` the way source mode does, with ids from `ids` for new blocks. */
const write = (ydoc: Y.Doc, next: string, ids = ["n1", "n2", "n3", "n4", "n5", "n6"]) => {
  const base = blocksOf(ydocNode(ydoc))
  const target = fromSource(next)
  const ops = diffBlocks(base, blocksOf(target))
  let k = 0
  applyBlockOps(
    ydoc.getXmlFragment(FIELD),
    assignBlockIds(base, target, ops, () => ids[k++] ?? `x${k}`),
    ops,
    "source",
  )
  return ops
}

const DOC = [
  "# Plan ^h1",
  "",
  "First paragraph ^p1",
  "",
  "Second paragraph ^p2",
  "",
  "- one ^l1",
  "- two ^l2",
  "",
  "Last ^p3",
  "",
].join("\n")

const kinds = (ops: ReadonlyArray<BlockOp>) => ops.map((op) => op.kind)

describe("diffBlocks", () => {
  test("the same text keeps every block", () => {
    expect(kinds(diff(DOC, DOC))).toEqual(["keep", "keep", "keep", "keep", "keep"])
  })

  test("an edited paragraph is an update of that block only", () => {
    const ops = diff(DOC, DOC.replace("Second paragraph", "Second, edited"))
    expect(ops).toEqual([
      { kind: "keep", from: 0, to: 0 },
      { kind: "keep", from: 1, to: 1 },
      { kind: "update", from: 2, to: 2 },
      { kind: "keep", from: 3, to: 3 },
      { kind: "keep", from: 4, to: 4 },
    ])
  })

  test("added and removed blocks are inserts and deletes; the rest is kept", () => {
    const added = diff(DOC, DOC.replace("Last ^p3", "New one\n\nLast ^p3"))
    expect(kinds(added)).toEqual(["keep", "keep", "keep", "keep", "insert", "keep"])
    const removed = diff(DOC, DOC.replace("First paragraph ^p1\n\n", ""))
    expect(kinds(removed)).toEqual(["keep", "delete", "keep", "keep", "keep"])
  })

  test("a block changed into another type is replaced", () => {
    const ops = diff(DOC, DOC.replace("Second paragraph ^p2", "## Second paragraph ^p2"))
    expect(kinds(ops)).toEqual(["keep", "keep", "insert", "delete", "keep", "keep"])
  })

  test("moved blocks keep the rest in place, and blocks pair by id rather than position", () => {
    const moved = diff(
      DOC,
      DOC.replace(
        "First paragraph ^p1\n\nSecond paragraph ^p2",
        "Second paragraph ^p2\n\nFirst paragraph ^p1",
      ),
    )
    expect(moved.filter((op) => op.kind !== "keep")).toHaveLength(2)
    const swapped = diff("A ^a\n\nB ^b\n", "B, edited ^b\n")
    expect(swapped).toEqual([
      { kind: "delete", from: 0 },
      { kind: "update", from: 1, to: 0 },
    ])
  })
})

describe("assignBlockIds", () => {
  test("new blocks and copies get fresh ids; an updated block keeps its id", () => {
    const base = blocksOf(fromSource("Kept ^k1\n\nEdited ^e1\n"))
    const next = fromSource("Kept ^k1\n\nEdited, now longer\n\nKept copy ^k1\n\nBrand new\n")
    const ops = diffBlocks(base, blocksOf(next))
    let k = 0
    const result = assignBlockIds(base, next, ops, () => `g${++k}`)
    expect(blocksOf(result).map((block) => block.attrs.id)).toEqual(["k1", "e1", "g1", "g2"])
  })
})

describe("applyBlockOps", () => {
  test("the Yjs document ends up with exactly the new text, untouched blocks keep their Yjs node", () => {
    const ydoc = ydocOf(DOC)
    const before = ydoc.getXmlFragment(FIELD).toArray()
    const next = DOC.replace("Second paragraph", "Second **bold** edit").replace(
      "- two ^l2",
      "- two ^l2\n- three ^l3",
    )
    write(ydoc, next)
    // Ids for the list items' paragraphs, which had none, are written with the list.
    expect(toSource(ydocToJson(ydoc))).toBe(
      next
        .replace("one ^l1", "one<!--audit:^n1--> ^l1")
        .replace("two ^l2", "two<!--audit:^n2--> ^l2")
        .replace("three ^l3", "three<!--audit:^n3--> ^l3"),
    )
    const after = ydoc.getXmlFragment(FIELD).toArray()
    expect(after[0]).toBe(before[0])
    expect(after[1]).toBe(before[1])
    // Updated in place, not replaced.
    expect(after[2]).toBe(before[2])
    expect(after[3]).toBe(before[3])
    expect(after[4]).toBe(before[4])
  })

  test("an update merges with someone else's concurrent edit inside the same block", () => {
    const ours = ydocOf("Alpha beta gamma ^p1\n\nOther ^p2\n")
    const theirs = new Y.Doc()
    Y.applyUpdate(theirs, Y.encodeStateAsUpdate(ours))
    // They type at the start of the paragraph; we edit its end in source mode.
    const text = theirs.getXmlFragment(FIELD).get(0) as Y.XmlElement
    ;(text.get(0) as Y.XmlText).insert(0, "Hey ")
    write(ours, "Alpha beta delta ^p1\n\nOther ^p2\n")
    Y.applyUpdate(ours, Y.encodeStateAsUpdate(theirs))
    Y.applyUpdate(theirs, Y.encodeStateAsUpdate(ours))
    expect(toSource(ydocToJson(ours))).toBe("Hey Alpha beta delta ^p1\n\nOther ^p2\n")
    expect(ydocToJson(theirs)).toEqual(ydocToJson(ours))
  })

  test("property: any document can be rewritten into any other", () => {
    const line = fc.constantFrom(
      "Plain text",
      "Text with **bold** and *italic*",
      "## Heading",
      "- item\n- other item",
      "1. first\n2. second",
      "> quoted",
      "```ts\nconst x = 1\n```",
      "- [ ] open\n- [x] done",
      "$$\nx^2\n$$",
      "See [[Doc]] and #tag",
      "| a | b |\n| - | - |\n| 1 | 2 |",
    )
    const doc = fc
      .array(fc.tuple(line, fc.option(fc.constantFrom("a1", "b2", "c3"), { nil: null })), {
        minLength: 1,
        maxLength: 6,
      })
      .map((blocks) =>
        blocks
          .map(([text, id], index) =>
            id === null || text.includes("\n") ? text : `${text} ^${id}${index}`,
          )
          .join("\n\n"),
      )
    fc.assert(
      fc.property(doc, doc, (a, b) => {
        const ydoc = ydocOf(a)
        const target = fromSource(b)
        const base = blocksOf(ydocNode(ydoc))
        const ops = diffBlocks(base, blocksOf(target))
        const withIds = assignBlockIds(base, target, ops)
        applyBlockOps(ydoc.getXmlFragment(FIELD), withIds, ops, "source")
        expect(ydocNode(ydoc).toJSON()).toEqual(withIds.toJSON())
        // Ids aside, the document is the text's.
        expect(strip(withIds.toJSON())).toEqual(strip(target.toJSON()))
      }),
      { numRuns: 200, seed: 20_261_129 },
    )
  })
})

describe("textChanges", () => {
  test("property: applying the changes gives the new text", () => {
    const text = fc
      .array(fc.constantFrom("a", "b", "\n", " ", "x"), { maxLength: 40 })
      .map((chars) => chars.join(""))
    fc.assert(
      fc.property(text, text, (a, b) => {
        const changes = ChangeSet.of(textChanges(a, b), a.length)
        expect(changes.apply(Text.of(a.split("\n"))).toString()).toBe(b)
      }),
      { numRuns: 500, seed: 20_261_129 },
    )
  })

  test("separate edits stay separate changes", () => {
    expect(textChanges("one\ntwo\nthree\n", "One\ntwo\nthree!\n")).toEqual([
      { from: 0, to: 1, insert: "O" },
      { from: 13, to: 13, insert: "!" },
    ])
  })
})

/** JSON without the `id` attributes. */
const strip = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value), (key, v: unknown) => (key === "id" ? undefined : v))

/** A plain-text view with a cursor, standing in for CodeMirror. */
const fakeView = (sync: () => SourceSync) => {
  let doc = Text.empty
  let cursor = 0
  return {
    view: {
      text: () => doc.toString(),
      applyRemote: (changes: ChangeSet) => {
        doc = changes.apply(doc)
        cursor = changes.mapPos(cursor, 1)
      },
    },
    start: (text: string) => {
      doc = Text.of(text.split("\n"))
    },
    type: (at: number, insert: string, to = at) => {
      const changes = ChangeSet.of({ from: at, to, insert }, doc.length)
      doc = changes.apply(doc)
      cursor = at + insert.length
      sync().local(changes)
    },
    text: () => doc.toString(),
    cursor: () => cursor,
  }
}

/** Two Yjs copies of a doc, each change sent to the other as the collab server would. */
const connected = () => {
  const ours = ydocOf("Alpha ^p1\n\nBeta ^p2\n\nGamma ^p3\n")
  const theirs = new Y.Doc()
  Y.applyUpdate(theirs, Y.encodeStateAsUpdate(ours))
  ours.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== "remote") Y.applyUpdate(theirs, update, "remote")
  })
  theirs.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== "remote") Y.applyUpdate(ours, update, "remote")
  })
  return { ours, theirs }
}

describe("SourceSync", () => {
  test("others' edits reach the text without moving the cursor or losing unsaved edits", () => {
    const { ours, theirs } = connected()
    let clock = 0
    let sync: SourceSync | null = null
    const view = fakeView(() => sync as SourceSync)
    sync = new SourceSync({ ydoc: ours, view: view.view, now: () => clock, debounceMs: 1e9 })
    view.start(sync.text)
    const at = view.text().indexOf("Gamma") + "Gamma".length
    view.type(at, " and more")
    // Someone prepends to the first paragraph while our edit is unsaved.
    const first = theirs.getXmlFragment(FIELD).get(0) as Y.XmlElement
    ;(first.get(0) as Y.XmlText).insert(0, "Hey ")
    expect(view.text()).toBe("Hey Alpha ^p1\n\nBeta ^p2\n\nGamma and more ^p3\n")
    expect(view.cursor()).toBe(view.text().indexOf(" ^p3"))
    expect(sync.flush()).toBe("applied")
    expect(toSource(ydocToJson(theirs))).toBe(view.text())
    clock += 1
    sync.destroy()
  })

  test("waits while the block it rewrites was edited by someone else in the last 2 s", () => {
    const { ours, theirs } = connected()
    let clock = 10_000
    let sync: SourceSync | null = null
    const view = fakeView(() => sync as SourceSync)
    sync = new SourceSync({ ydoc: ours, view: view.view, now: () => clock, debounceMs: 1e9 })
    view.start(sync.text)
    const second = theirs.getXmlFragment(FIELD).get(1) as Y.XmlElement
    ;(second.get(0) as Y.XmlText).insert(4, "!")
    expect(view.text()).toBe("Alpha ^p1\n\nBeta! ^p2\n\nGamma ^p3\n")
    // Our edit to another block goes through at once.
    view.type(0, "A: ")
    expect(sync.flush()).toBe("applied")
    // An edit to their busy block waits, then is diffed again and applied.
    view.type(view.text().indexOf("Beta!") + 5, "?")
    clock += 500
    expect(sync.flush()).toBe("waiting")
    ;(second.get(0) as Y.XmlText).insert(0, "X")
    clock += 1999
    expect(sync.flush()).toBe("waiting")
    clock += 1
    expect(sync.flush()).toBe("applied")
    expect(toSource(ydocToJson(theirs))).toBe("A: Alpha ^p1\n\nXBeta!? ^p2\n\nGamma ^p3\n")
    sync.destroy()
  })

  test("text written another way stays as typed; new blocks get ids shown in the text", () => {
    const ours = ydocOf("Alpha ^p1\n")
    let sync: SourceSync | null = null
    const view = fakeView(() => sync as SourceSync)
    sync = new SourceSync({ ydoc: ours, view: view.view, debounceMs: 1e9 })
    view.start(sync.text)
    view.type(view.text().length, "\n* _new_ item")
    expect(sync.flush()).toBe("applied")
    const json = ydocToJson(ours)
    const list = json.content?.[1]
    expect(list?.type).toBe("bulletList")
    const item = list?.content?.[0]
    const itemId = item?.attrs?.id
    const paragraphId = item?.content?.[0]?.attrs?.id
    expect(typeof itemId).toBe("string")
    expect(typeof paragraphId).toBe("string")
    expect(view.text()).toBe(
      `Alpha ^p1\n\n* _new_ item<!--audit:^${String(paragraphId)}--> ^${String(itemId)}`,
    )
    // Nothing to write after that: the text and the doc agree.
    expect(sync.flush()).toBe("unchanged")
    sync.destroy()
  })
})

/** A guard the test settles by hand, counting its runs. */
const manualGuard = () => {
  const runs: Array<PromiseWithResolvers<void>> = []
  return {
    runs,
    guard: () => {
      const run = Promise.withResolvers<void>()
      runs.push(run)
      return run.promise
    },
  }
}

describe("SourceSync: the version before the first write", () => {
  test("nothing is written until it is taken, then the edits go through", async () => {
    const ydoc = ydocOf("Alpha ^p1\n")
    const { runs, guard } = manualGuard()
    const states: string[] = []
    let sync: SourceSync | null = null
    const view = fakeView(() => sync as SourceSync)
    sync = new SourceSync({
      ydoc,
      view: view.view,
      debounceMs: 1e9,
      beforeFirstWrite: guard,
      onState: (state) => states.push(state),
    })
    view.start(sync.text)
    view.type(view.text().indexOf(" ^p1"), " edited")
    // Started by the first edit.
    expect(runs).toHaveLength(1)
    expect(sync.flush(true)).toBe("waiting")
    expect(states.at(-1)).toBe("snapshot")
    expect(toSource(ydocToJson(ydoc))).toBe("Alpha ^p1\n")
    runs[0]?.resolve()
    await runs[0]?.promise
    expect(toSource(ydocToJson(ydoc))).toBe("Alpha edited ^p1\n")
    // Taken once per session.
    view.type(0, "A")
    expect(sync.flush()).toBe("applied")
    expect(runs).toHaveLength(1)
    sync.destroy()
  })

  test("when it fails nothing is written, and it is tried again", async () => {
    const ydoc = ydocOf("Alpha ^p1\n")
    const { runs, guard } = manualGuard()
    const states: string[] = []
    let sync: SourceSync | null = null
    const view = fakeView(() => sync as SourceSync)
    sync = new SourceSync({
      ydoc,
      view: view.view,
      debounceMs: 1e9,
      retryMs: 1e9,
      beforeFirstWrite: guard,
      onState: (state) => states.push(state),
    })
    view.start(sync.text)
    view.type(0, "X")
    runs[0]?.reject(new Error("offline"))
    await runs[0]?.promise.catch(() => {})
    expect(states.at(-1)).toBe("snapshot-failed")
    expect(toSource(ydocToJson(ydoc))).toBe("Alpha ^p1\n")
    expect(sync.flush()).toBe("waiting")
    expect(runs).toHaveLength(2)
    runs[1]?.resolve()
    await runs[1]?.promise
    expect(toSource(ydocToJson(ydoc))).toBe("XAlpha ^p1\n")
    sync.destroy()
  })

  test("leaving source mode before it is taken keeps the text, with others' edits, until it is", async () => {
    const { ours, theirs } = connected()
    const { runs, guard } = manualGuard()
    let sync: SourceSync | null = null
    const view = fakeView(() => sync as SourceSync)
    sync = new SourceSync({ ydoc: ours, view: view.view, debounceMs: 1e9, beforeFirstWrite: guard })
    view.start(sync.text)
    view.type(view.text().indexOf(" ^p3"), " mine")
    sync.destroy()
    expect(toSource(ydocToJson(ours))).toBe("Alpha ^p1\n\nBeta ^p2\n\nGamma ^p3\n")
    // Someone edits meanwhile; that edit must survive ours.
    const first = theirs.getXmlFragment(FIELD).get(0) as Y.XmlElement
    ;(first.get(0) as Y.XmlText).insert(0, "Hey ")
    runs[0]?.resolve()
    await runs[0]?.promise
    expect(toSource(ydocToJson(theirs))).toBe("Hey Alpha ^p1\n\nBeta ^p2\n\nGamma mine ^p3\n")
    // Detached once written: later changes no longer reach it.
    view.type(0, "late ")
    expect(toSource(ydocToJson(theirs))).not.toContain("late")
  })
})

describe("SourceSync: unsaved edits are never dropped", () => {
  test("a failing version keeps the edits on leaving; a later session writes them, merged with others' edits", async () => {
    const { ours, theirs } = connected()
    const failing = manualGuard()
    const kept: SourceDraft[] = []
    let sync: SourceSync | null = null
    const view = fakeView(() => sync as SourceSync)
    sync = new SourceSync({
      ydoc: ours,
      view: view.view,
      debounceMs: 1e9,
      retryMs: 1e9,
      beforeFirstWrite: failing.guard,
      onUnsaved: (draft) => kept.push(draft),
    })
    view.start(sync.text)
    view.type(view.text().indexOf(" ^p3"), " mine")
    failing.runs[0]?.reject(new Error("offline"))
    await failing.runs[0]?.promise.catch(() => {})
    sync.destroy()
    expect(kept).toHaveLength(1)
    expect(kept[0]?.text).toBe("Alpha ^p1\n\nBeta ^p2\n\nGamma mine ^p3\n")
    expect(toSource(ydocToJson(ours))).toBe("Alpha ^p1\n\nBeta ^p2\n\nGamma ^p3\n")

    // Someone edits meanwhile; the kept edits come back on top of it.
    const first = theirs.getXmlFragment(FIELD).get(0) as Y.XmlElement
    ;(first.get(0) as Y.XmlText).insert(0, "Hey ")
    const working = manualGuard()
    const states: string[] = []
    const restored = new SourceSync({
      ydoc: ours,
      view: { text: () => restored.text, applyRemote: () => {} },
      debounceMs: 1e9,
      beforeFirstWrite: working.guard,
      restore: kept[0],
      onState: (state) => states.push(state),
    })
    expect(restored.dirty).toBe(true)
    expect(restored.text).toBe("Hey Alpha ^p1\n\nBeta ^p2\n\nGamma mine ^p3\n")
    expect(restored.retry()).toBe("waiting")
    working.runs[0]?.resolve()
    await working.runs[0]?.promise
    expect(states.at(-1)).toBe("saved")
    expect(toSource(ydocToJson(theirs))).toBe("Hey Alpha ^p1\n\nBeta ^p2\n\nGamma mine ^p3\n")
    restored.destroy()
  })

  test("leaving while the version is being taken hands the edits over, and keeps them when it fails", async () => {
    const ydoc = ydocOf("Alpha ^p1\n")
    const { runs, guard } = manualGuard()
    const kept: SourceDraft[] = []
    let sync: SourceSync | null = null
    const view = fakeView(() => sync as SourceSync)
    sync = new SourceSync({
      ydoc,
      view: view.view,
      debounceMs: 1e9,
      beforeFirstWrite: guard,
      onUnsaved: (draft) => kept.push(draft),
    })
    view.start(sync.text)
    view.type(0, "X")
    sync.destroy()
    expect(kept.map((draft) => draft.text)).toEqual(["XAlpha ^p1\n"])
    runs[0]?.reject(new Error("offline"))
    await runs[0]?.promise.catch(() => {})
    expect(toSource(ydocToJson(ydoc))).toBe("Alpha ^p1\n")
    // Only the person's Discard clears them; the sync never retracts the hand-over.
    expect(kept).toHaveLength(1)
  })

  test("text that cannot be saved is handed over on leaving", () => {
    const ydoc = ydocOf("Alpha ^p1\n")
    const kept: SourceDraft[] = []
    let sync: SourceSync | null = null
    const view = fakeView(() => sync as SourceSync)
    sync = new SourceSync({
      ydoc,
      view: view.view,
      debounceMs: 1e9,
      onUnsaved: (draft) => kept.push(draft),
    })
    view.start(sync.text)
    const huge = "word ".repeat(250_000)
    view.type(0, huge)
    sync.destroy()
    expect(kept[0]?.text.startsWith(huge)).toBe(true)
    expect(toSource(ydocToJson(ydoc))).toBe("Alpha ^p1\n")
  })

  test("Discard returns the text to the doc and writes nothing", () => {
    const ydoc = ydocOf("Alpha ^p1\n")
    const { guard } = manualGuard()
    const kept: SourceDraft[] = []
    let sync: SourceSync | null = null
    const view = fakeView(() => sync as SourceSync)
    sync = new SourceSync({
      ydoc,
      view: view.view,
      debounceMs: 1e9,
      beforeFirstWrite: guard,
      onUnsaved: (draft) => kept.push(draft),
    })
    view.start(sync.text)
    view.type(0, "X")
    sync.discard()
    expect(view.text()).toBe("Alpha ^p1\n")
    expect(sync.dirty).toBe(false)
    sync.destroy()
    expect(kept).toEqual([])
    expect(toSource(ydocToJson(ydoc))).toBe("Alpha ^p1\n")
  })
})
