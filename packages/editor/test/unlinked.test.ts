import { describe, expect, test } from "bun:test"
import type { JsonNode } from "../src/json.ts"
import { findUnlinked, linkFirstUnlinked } from "../src/unlinked.ts"

const text = (value: string, marks?: JsonNode["marks"]): JsonNode => ({
  type: "text",
  text: value,
  ...(marks === undefined ? {} : { marks }),
})
const doc = (...content: ReadonlyArray<JsonNode>): JsonNode => ({ type: "doc", content })
const paragraph = (...content: ReadonlyArray<JsonNode>): JsonNode => ({
  type: "paragraph",
  content,
})
const target = { targetId: "01900000-0000-7000-8000-00000000000a", title: "Road map" }

describe("findUnlinked", () => {
  test("matches whole words, any case, outside code, links and atoms", () => {
    const json = doc(
      paragraph(text("The road map and the Road Map.")),
      paragraph(text("roadmapping, road maps, xroad map")),
      paragraph(text("road map", [{ type: "code" }])),
      paragraph(text("road map", [{ type: "link", attrs: { href: "https://x.test" } }])),
      { type: "codeBlock", content: [text("road map")] },
      paragraph({ type: "wikilink", attrs: { title: "Road map", alias: null } }),
      {
        type: "bulletList",
        content: [{ type: "listItem", content: [paragraph(text("(road map)"))] }],
      },
    )
    expect(findUnlinked(json, ["Road map"]).map((hit) => hit.text)).toEqual([
      "road map",
      "Road Map",
      "road map",
    ])
  })

  test("snippets show the text around the match, atoms as their text", () => {
    const long = "word ".repeat(30)
    const json = doc(
      paragraph(
        { type: "mention", attrs: { id: "x", label: "Mia" } },
        text(` ${long}see the road map ${long}`),
      ),
    )
    const [hit] = findUnlinked(json, ["road map"])
    expect(hit?.snippet.startsWith("…")).toBe(true)
    expect(hit?.snippet.endsWith("…")).toBe(true)
    expect(hit?.snippet).toContain("see the road map")
  })

  test("aliases and letters beyond ASCII", () => {
    const json = doc(paragraph(text("Ver a Ação rápida e ação rápidas")))
    expect(findUnlinked(json, ["ação rápida"]).map((hit) => hit.text)).toEqual(["Ação rápida"])
  })
})

describe("linkFirstUnlinked", () => {
  test("replaces only the first occurrence, keeping marks and the written text as alias", () => {
    const json = doc(
      paragraph(text("see the ROAD MAP and road map", [{ type: "italic" }])),
      paragraph(text("Road map")),
    )
    expect(linkFirstUnlinked(json, ["Road map"], target)).toEqual(
      doc(
        paragraph(
          text("see the ", [{ type: "italic" }]),
          {
            type: "wikilink",
            attrs: {
              targetType: "doc",
              targetId: target.targetId,
              anchor: null,
              alias: "ROAD MAP",
              title: "Road map",
            },
          },
          text(" and road map", [{ type: "italic" }]),
        ),
        paragraph(text("Road map")),
      ),
    )
  })

  test("an exact title needs no alias; nothing to link answers null", () => {
    const linked = linkFirstUnlinked(doc(paragraph(text("Road map"))), ["Road map"], target)
    expect(linked?.content?.[0]?.content).toEqual([
      {
        type: "wikilink",
        attrs: {
          targetType: "doc",
          targetId: target.targetId,
          anchor: null,
          alias: null,
          title: "Road map",
        },
      },
    ])
    expect(linkFirstUnlinked(doc(paragraph(text("roadmap"))), ["Road map"], target)).toBeNull()
  })
})
