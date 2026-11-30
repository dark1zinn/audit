import { expect, test } from "bun:test"
import type { JsonNode } from "../src/json.ts"
import { sliceSection } from "../src/section.ts"

const text = (value: string): JsonNode => ({ type: "text", text: value })
const p = (value: string, id?: string): JsonNode => ({
  type: "paragraph",
  ...(id === undefined ? {} : { attrs: { id } }),
  content: [text(value)],
})
const h = (level: number, value: string, id: string): JsonNode => ({
  type: "heading",
  attrs: { level, id },
  content: [text(value)],
})

const doc: JsonNode = {
  type: "doc",
  content: [
    p("intro"),
    h(1, "One", "h-one"),
    p("one body"),
    h(2, "Sub", "h-sub"),
    p("sub body", "para1"),
    h(1, "Two", "h-two"),
    p("two body"),
    {
      type: "orderedList",
      attrs: { start: 3 },
      content: [
        { type: "listItem", attrs: { id: "item1" }, content: [p("first")] },
        { type: "listItem", attrs: { id: "item2" }, content: [p("second")] },
      ],
    },
    { type: "blockquote", attrs: { id: "quote1" }, content: [p("inner", "deep1")] },
  ],
}

test("no anchor is the whole doc", () => {
  expect(sliceSection(doc, null)).toEqual({ type: "doc", content: doc.content ?? [] })
})

test("a heading takes the blocks up to the next heading of the same or a higher level", () => {
  expect(sliceSection(doc, "h-one")?.content).toEqual([
    h(1, "One", "h-one"),
    p("one body"),
    h(2, "Sub", "h-sub"),
    p("sub body", "para1"),
  ])
  expect(sliceSection(doc, "h-sub")?.content).toEqual([
    h(2, "Sub", "h-sub"),
    p("sub body", "para1"),
  ])
  expect(sliceSection(doc, "h-two")?.content?.length).toBe(4)
})

test("a block id, with or without ^, is that block", () => {
  expect(sliceSection(doc, "^para1")?.content).toEqual([p("sub body", "para1")])
  expect(sliceSection(doc, "para1")?.content).toEqual([p("sub body", "para1")])
  expect(sliceSection(doc, "^deep1")?.content).toEqual([p("inner", "deep1")])
  expect(sliceSection(doc, "^quote1")?.content?.[0]?.type).toBe("blockquote")
})

test("a list item stands in a list of its parent's kind, without the start", () => {
  expect(sliceSection(doc, "^item2")).toEqual({
    type: "doc",
    content: [
      {
        type: "orderedList",
        content: [{ type: "listItem", attrs: { id: "item2" }, content: [p("second")] }],
      },
    ],
  })
})

test("an unknown anchor or malformed content is null", () => {
  expect(sliceSection(doc, "^nope")).toBeNull()
  expect(sliceSection(doc, "^")).toBeNull()
  expect(sliceSection(null, null)).toBeNull()
  expect(sliceSection("text", "h-one")).toBeNull()
})
