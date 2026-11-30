import { describe, expect, test } from "bun:test"
import { calloutKind } from "../src/extensions.ts"
import { parseFrontMatter, writeFrontMatter } from "../src/frontmatter.ts"
import type { JsonNode } from "../src/json.ts"
import { jsonToMarkdown, markdownToJson } from "../src/markdown.ts"
import { sanitizeRichDoc } from "../src/sanitize.ts"

const ID = "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b"
const doc = (...content: JsonNode[]): JsonNode => ({ type: "doc", content })
const para = (...content: JsonNode[]): JsonNode =>
  content.length > 0 ? { type: "paragraph", content } : { type: "paragraph" }
const text = (value: string, ...marks: string[]): JsonNode =>
  marks.length > 0
    ? { type: "text", text: value, marks: marks.map((type) => ({ type })) }
    : { type: "text", text: value }
const link = (value: string, href: string): JsonNode => ({
  type: "text",
  text: value,
  marks: [{ type: "link", attrs: { href } }],
})
const blocks = (markdown: string) => markdownToJson(markdown).content!
const inline = (markdown: string) => blocks(markdown)[0]!.content!
const item = (type: string, value: string, ...rest: JsonNode[]): JsonNode => ({
  type,
  ...(type === "taskItem" ? { attrs: { checked: value === "done" } } : {}),
  content: [para(text(value)), ...rest],
})
const cell = (value: string, colspan = 1): JsonNode => ({
  type: "tableCell",
  attrs: { colspan, rowspan: 1, colwidth: null },
  content: [para(text(value))],
})
const wikilink = (attrs: Record<string, unknown>): JsonNode => ({
  type: "wikilink",
  attrs: { targetType: "doc", targetId: null, anchor: null, alias: null, ...attrs },
})
const withId = (node: JsonNode, id: string): JsonNode => ({ ...node, attrs: { ...node.attrs, id } })

/** Export, import, compare; the stored form is what the sanitiser keeps. */
const roundTrips = (json: JsonNode, mode: "portable" | "lossless" = "lossless") => {
  const markdown = jsonToMarkdown(json, { mode })
  expect(sanitizeRichDoc(markdownToJson(markdown), "doc")).toEqual(sanitizeRichDoc(json, "doc"))
  return markdown
}

describe("links and autolinks", () => {
  test("inline links, angle autolinks and bare URLs become link marks", () => {
    expect(inline("[docs](https://example.test/a) <https://b.test> https://c.test/x.")).toEqual([
      link("docs", "https://example.test/a"),
      text(" "),
      link("https://b.test", "https://b.test"),
      text(" "),
      link("https://c.test/x", "https://c.test/x"),
      text("."),
    ])
  })

  test("export keeps the destination; a link to its own URL is an autolink", () => {
    const json = doc(
      para(link("docs", "/docs/a b"), text(" and "), link("https://x.test", "https://x.test")),
    )
    expect(roundTrips(json, "portable")).toBe("[docs](</docs/a b>) and <https://x.test>\n")
  })

  test("URLs in plain text are escaped so they stay text", () => {
    expect(roundTrips(doc(para(text("see https://x.test"))))).toBe("see https\\://x.test\n")
  })
})

describe("emphasis, strike, underline, highlight, code", () => {
  test("each mark has its syntax", () => {
    const json = doc(
      para(
        text("b", "bold"),
        text(" "),
        text("i", "italic"),
        text(" "),
        text("s", "strike"),
        text(" "),
        text("u", "underline"),
        text(" "),
        text("h", "highlight"),
        text(" "),
        text("c", "code"),
      ),
    )
    expect(roundTrips(json, "portable")).toBe("**b** *i* ~~s~~ <u>u</u> ==h== `c`\n")
  })

  test("overlapping marks nest and round-trip", () => {
    const json = doc(para(text("a", "bold"), text("b", "bold", "italic"), text("c", "italic")))
    roundTrips(json)
  })

  test("_underscores_ import as italic, but not inside words", () => {
    expect(inline("_a_ snake_case_name")).toEqual([text("a", "italic"), text(" snake_case_name")])
  })
})

describe("escaping", () => {
  test("syntax characters in text survive a round trip", () => {
    const literal = "*a* _b_ `c` [d](e) #tag ~~f~~ ==g== $h$ <u>i</u> | ^j ![[k]] &amp; \\ 1. "
    const markdown = roundTrips(doc(para(text(literal))))
    expect(markdown).toContain("\\*a\\*")
    expect(markdown).toContain("\\#tag")
  })

  test("text that starts like a block is escaped at the line start", () => {
    for (const start of ["# h", "> q", "- l", "+ l", "1. o", "2) o", "---", "| a |", "```"]) {
      roundTrips(doc(para(text(start))))
    }
    expect(jsonToMarkdown(doc(para(text("# not a heading"))))).toBe("\\# not a heading\n")
  })

  test("leading and trailing spaces are kept as character references", () => {
    expect(roundTrips(doc(para(text(" a "))))).toBe("&#32;a&#32;\n")
  })
})

describe("lists", () => {
  test("nested bullet, ordered and task lists indent by their marker width", () => {
    const json = doc({
      type: "orderedList",
      attrs: { start: 1 },
      content: [
        item("listItem", "one", {
          type: "bulletList",
          content: [
            item("listItem", "a", { type: "taskList", content: [item("taskItem", "done")] }),
          ],
        }),
        item("listItem", "two"),
      ],
    })
    expect(roundTrips(json, "portable")).toBe("1. one\n   - a\n     - [x] done\n2. two\n")
  })

  test("Obsidian's tab-indented lists nest", () => {
    const list = blocks("- a\n\t- b")[0]!
    expect(list.content![0]!.content![1]!.type).toBe("bulletList")
  })

  test("two adjacent lists of one kind stay two lists", () => {
    const json = doc(
      { type: "bulletList", content: [{ type: "listItem", content: [para(text("a"))] }] },
      { type: "bulletList", content: [{ type: "listItem", content: [para(text("b"))] }] },
    )
    expect(roundTrips(json, "portable")).toBe("- a\n\n* b\n")
  })
})

describe("tables", () => {
  test("GFM tables keep column alignment", () => {
    const table = blocks("| a | b |\n| :-- | --: |\n| 1 | x\\|y |")[0]!
    expect(table.content![0]!.content![1]!.attrs).toEqual({ align: "right" })
    expect(table.content![1]!.content![1]!.content![0]!.content).toEqual([text("x|y")])
    roundTrips(doc(table))
  })

  test("merged cells survive lossless export as JSON before a GFM preview", () => {
    const json = doc({
      type: "table",
      content: [
        { type: "tableRow", content: [cell("wide", 2)] },
        { type: "tableRow", content: [cell("a"), cell("b")] },
      ],
    })
    const markdown = roundTrips(json)
    expect(markdown.startsWith("<!--audit:table:{")).toBe(true)
  })
})

describe("code blocks", () => {
  test("fences carry the language and outgrow backticks inside", () => {
    const json = doc({
      type: "codeBlock",
      attrs: { language: "mermaid" },
      content: [{ type: "text", text: "graph TD\n```\nA-->B" }],
    })
    expect(roundTrips(json)).toBe("````mermaid\ngraph TD\n```\nA-->B\n````\n")
  })
})

describe("callouts", () => {
  test("type, title and folding round-trip; unknown and alias types render as known kinds", () => {
    const json = doc({
      type: "callout",
      attrs: { type: "faq", title: "Why?", foldable: true, folded: true },
      content: [para(text("Because."))],
    })
    expect(roundTrips(json)).toBe("> [!faq]- Why?\n> Because.\n")
    expect(calloutKind("faq")).toBe("question")
    expect(calloutKind("whatever")).toBe("note")
    expect(calloutKind("danger")).toBe("danger")
  })

  test("legacy callouts and their stored attributes stay valid", () => {
    expect(blocks("> [!warning]\n> Careful")[0]!.attrs).toEqual({ type: "warning" })
    const old = doc({ type: "callout", attrs: { type: "info" }, content: [para(text("x"))] })
    expect(sanitizeRichDoc(old, "doc").content![0]!.attrs).toEqual({
      id: null,
      type: "info",
      title: null,
      foldable: false,
      folded: false,
    })
  })
})

describe("footnotes", () => {
  test("references and definitions; definitions gather at the end", () => {
    const parsed = markdownToJson("Text[^1].\n\n[^1]: The note.\n    More.\n\nAfter.")
    expect(parsed.content!.map((node) => node.type)).toEqual([
      "paragraph",
      "paragraph",
      "footnotes",
    ])
    expect(parsed.content![0]!.content![1]).toEqual({ type: "footnoteRef", attrs: { id: "1" } })
    const json = doc(para(text("a"), { type: "footnoteRef", attrs: { id: "n" } }), {
      type: "footnotes",
      content: [
        { type: "footnote", attrs: { id: "n" }, content: [para(text("one")), para(text("two"))] },
      ],
    })
    expect(roundTrips(json)).toBe("a[^n]\n\n[^n]: one\n\n    two\n")
  })
})

describe("math", () => {
  test("inline $…$ and block $$…$$", () => {
    expect(inline("costs $5 and $x^2$ ok")).toEqual([
      text("costs $5 and "),
      { type: "mathInline", attrs: { latex: "x^2" } },
      text(" ok"),
    ])
    const json = doc(para({ type: "mathInline", attrs: { latex: "a_1" } }, text("2")), {
      type: "mathBlock",
      attrs: { latex: "\\int_0^1 x\\,dx" },
    })
    expect(roundTrips(json)).toBe("$a_1$<!---->2\n\n$$\n\\int_0^1 x\\,dx\n$$\n")
  })
})

describe("wikilinks and embeds", () => {
  test("portable forms read as unresolved links of the implied type", () => {
    expect(
      inline("[[Plan#Goals|the plan]] [[ENG-142]] [[@ada]] [[~general]] [[#Intro]] [[#^abc]]"),
    ).toEqual([
      wikilink({ title: "Plan", anchor: "Goals", alias: "the plan" }),
      text(" "),
      wikilink({ targetType: "task", title: "ENG-142" }),
      text(" "),
      wikilink({ targetType: "user", title: "ada" }),
      text(" "),
      wikilink({ targetType: "channel", title: "general" }),
      text(" "),
      wikilink({ title: "", anchor: "Intro" }),
      text(" "),
      wikilink({ title: "", anchor: "^abc" }),
    ])
  })

  test("channels are written [[~name]]; titles starting with @ or ~ are escaped", () => {
    const json = doc(
      para(
        wikilink({ targetType: "channel", title: "general" }),
        text(" "),
        wikilink({ title: "~home" }),
        text(" "),
        wikilink({ title: "@me" }),
      ),
    )
    expect(roundTrips(json, "portable")).toBe("[[~general]] [[\\~home]] [[\\@me]]\n")
  })

  test("portable export writes links into the exported doc as same-note links", () => {
    const json = doc(
      para(
        wikilink({ targetId: ID, title: "This doc", anchor: "h-1" }),
        text(" "),
        wikilink({ targetId: ID, title: "This doc", anchor: "^b1" }),
      ),
    )
    expect(
      jsonToMarkdown(json, { docId: ID, resolveAnchor: ({ anchor }) => `Heading ${anchor}` }),
    ).toBe("[[#Heading h-1]] [[#^b1]]\n")
    expect(jsonToMarkdown(json, { docId: ID, mode: "lossless" })).toBe(
      `[[This doc#h-1]]<!--audit:doc:${ID}#h-1--> [[This doc#^b1]]<!--audit:doc:${ID}#%5Eb1-->\n`,
    )
  })

  test("lossless export adds the id and anchor in a comment", () => {
    const json = doc(
      para(wikilink({ targetId: ID, title: "Plan", anchor: "h-1", alias: "the plan" })),
    )
    expect(roundTrips(json)).toBe(`[[Plan#h-1|the plan]]<!--audit:doc:${ID}#h-1-->\n`)
  })

  test("portable export uses the current title and heading text", () => {
    const json = doc(para(wikilink({ targetId: ID, title: "Old", anchor: "h-1" })))
    const markdown = jsonToMarkdown(json, {
      resolveTitle: () => "New title",
      resolveAnchor: () => "Goals",
    })
    expect(markdown).toBe("[[New title#Goals]]\n")
  })

  test("embeds are block lines, files by extension", () => {
    expect(blocks("![[Plan#^abc]]\n\n![[diagram.png]]")).toEqual([
      {
        type: "embed",
        attrs: { targetType: "doc", targetId: null, anchor: "^abc", title: "Plan" },
      },
      {
        type: "embed",
        attrs: { targetType: "file", targetId: null, anchor: null, title: "diagram.png" },
      },
    ])
    roundTrips(
      doc({
        type: "embed",
        attrs: { id: "e1", targetType: "doc", targetId: ID, anchor: null, title: "Plan" },
      }),
    )
  })

  test("old mention-based links stay valid", () => {
    const old = doc(para({ type: "mention", attrs: { id: ID, type: "doc", label: "Plan" } }))
    expect(sanitizeRichDoc(old, "doc")).toEqual(old as never)
  })
})

describe("tags", () => {
  test("#tags and nested tags; not inside words or all digits", () => {
    expect(inline("#Area/sub-tag C# #123 x")).toEqual([
      { type: "tag", attrs: { path: "area/sub-tag" } },
      text(" C# #123 x"),
    ])
    roundTrips(doc(para(text("a"), { type: "tag", attrs: { path: "x" } }, text("b"))))
  })
})

describe("task embeds and mentions", () => {
  test("[task:id] round-trips", () => {
    const json = doc({ type: "taskEmbed", attrs: { taskId: ID } })
    expect(roundTrips(json, "portable")).toBe(`[task:${ID}]\n`)
  })

  test("mentions are @label in portable mode and keep their id in lossless mode", () => {
    const json = doc(para({ type: "mention", attrs: { id: ID, type: "user", label: "Ada" } }))
    expect(jsonToMarkdown(json)).toBe("@Ada\n")
    expect(roundTrips(json)).toBe(`[@Ada](audit:user/${ID})\n`)
  })
})

describe("block ids", () => {
  test("^id ends paragraphs, headings and list items; structured blocks take a line after", () => {
    const json = doc(
      withId({ type: "heading", attrs: { level: 2 }, content: [text("H")] }, "h1"),
      withId(para(text("p")), "p1"),
      {
        type: "bulletList",
        content: [withId({ type: "listItem", content: [withId(para(text("i")), "ip")] }, "li")],
      },
      withId({ type: "blockquote", content: [para(text("q"))] }, "q1"),
    )
    expect(roundTrips(json)).toBe("## H ^h1\n\np ^p1\n\n- i<!--audit:^ip--> ^li\n\n> q\n\n^q1\n")
  })

  test("portable export writes only the ids something links to", () => {
    const json = doc(withId(para(text("a")), "a1"), withId(para(text("b")), "b1"))
    expect(jsonToMarkdown(json, { blockIds: new Set(["b1"]) })).toBe("a\n\nb ^b1\n")
  })
})

describe("front matter", () => {
  test("parse and write the flat YAML subset", () => {
    const data = {
      aliases: ["Plan", "The plan"],
      tags: ["a/b"],
      due: "2026-12-01",
      done: false,
      n: 3,
    }
    const written = writeFrontMatter(data, "# Body\n")
    expect(written).toBe(
      "---\naliases:\n  - Plan\n  - The plan\ntags:\n  - a/b\ndue: 2026-12-01\ndone: false\nn: 3\n---\n# Body\n",
    )
    expect(parseFrontMatter(written)).toEqual({ data, body: "# Body\n" })
    expect(parseFrontMatter("---\ntags: [x, 'y z']\nempty:\n---\nbody")).toEqual({
      data: { tags: ["x", "y z"], empty: null },
      body: "body",
    })
  })

  test("import skips front matter; a leading divider is written so it is not mistaken for it", () => {
    expect(blocks("---\ntitle: x\n---\n# Hi")).toEqual([
      { type: "heading", attrs: { level: 1 }, content: [text("Hi")] },
    ])
    const json = doc({ type: "horizontalRule" }, para(text("a: b")), { type: "horizontalRule" })
    expect(roundTrips(json)).toBe("***\n\na: b\n\n---\n")
  })
})

describe("hard breaks and empty paragraphs", () => {
  test("a hard break is a backslash line end, or <br> at the end", () => {
    const json = doc(para(text("a"), { type: "hardBreak" }, text(" b"), { type: "hardBreak" }))
    expect(roundTrips(json)).toBe("a\\\n&#32;b<br>\n")
  })

  test("empty paragraphs between blocks are <p></p>", () => {
    expect(roundTrips(doc(para(text("a")), para(), para(text("b"))))).toBe("a\n\n<p></p>\n\nb\n")
  })
})
