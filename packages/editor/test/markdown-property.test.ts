import { describe, expect, test } from "bun:test"
import * as fc from "fast-check"
import type { JsonNode } from "../src/json.ts"
import { jsonToMarkdown, markdownToJson } from "../src/markdown.ts"
import { sanitizeRichDoc } from "../src/sanitize.ts"
import { schema } from "../src/schema.ts"

/** ProseMirror's own normal form: default attributes filled in, adjacent text merged. */
const normalise = (doc: JsonNode): unknown =>
  schema.nodeFromJSON(sanitizeRichDoc(doc, "doc")).toJSON()

const RUNS = 400
const SEED = 20_261_129

const UUIDS = [
  "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b",
  "0b2e9a4c-1d3f-4a5b-8c6d-7e8f9a0b1c2d",
  "f00dfeed-0000-4000-8000-00000000beef",
]
const FILES = UUIDS.map((id) => `/files/${id}`)

/** Characters that are syntax somewhere in the dialect, plus ordinary text. */
const CHARS = [..."ab Zé1 ", ..."*_`[]#~=$<>|^!&:/\\@-+.()'\"%{}", "\u00a0", "\t", "日"]
const textArb = fc
  .array(fc.constantFrom(...CHARS), { minLength: 1, maxLength: 8 })
  .map((chars) => chars.join(""))
const wordArb = fc
  .array(fc.constantFrom(..."abcdefghxyz019"), { minLength: 1, maxLength: 6 })
  .map((chars) => chars.join(""))
/** Titles, labels and aliases: anything but control characters, trimmed by nothing. */
const labelArb = fc
  .array(fc.constantFrom(..."ab Zé1#|[]\\`<>*_@^!:-"), { minLength: 1, maxLength: 8 })
  .map((chars) => chars.join(""))
  .filter((value) => value.trim() === value && value.length > 0)
const blockIdArb = fc.option(
  fc.array(fc.constantFrom(..."abc123-Z"), { minLength: 1, maxLength: 8 }).map((c) => c.join("")),
  { nil: null },
)
const hrefArb = fc.constantFrom(
  "https://example.test/a",
  "https://example.test/a_(b)",
  "mailto:ada@example.test",
  "/docs/a b",
  "#intro",
  "",
  "https://x.test/?q=[1]&r=<2>",
)

type Mark = { type: string; attrs?: Record<string, unknown> }
const marksArb: fc.Arbitrary<Mark[]> = fc.oneof(
  { weight: 1, arbitrary: fc.constant<Mark[]>([{ type: "code" }]) },
  {
    weight: 4,
    arbitrary: fc
      .record({
        bold: fc.boolean(),
        italic: fc.boolean(),
        strike: fc.boolean(),
        underline: fc.boolean(),
        highlight: fc.boolean(),
        link: fc.option(hrefArb, { nil: null }),
      })
      .map((flags) => {
        const marks: Mark[] = []
        if (flags.link !== null) marks.push({ type: "link", attrs: { href: flags.link } })
        for (const type of ["bold", "italic", "strike", "underline", "highlight"] as const) {
          if (flags[type]) marks.push({ type })
        }
        return marks
      }),
  },
)
const withMarks = (node: JsonNode, marks: Mark[]): JsonNode =>
  marks.length > 0 ? { ...node, marks } : node
const atomMarks = marksArb.map((marks) => marks.filter((mark) => mark.type !== "code"))

const latexArb = fc
  .array(fc.constantFrom(..."xy2^_{}\\+ ab"), { minLength: 1, maxLength: 8 })
  .map((c) => c.join("").trim())
  .filter((latex) => latex.length > 0 && !latex.endsWith("\\"))

interface Options {
  readonly lossless: boolean
}

const inlineArb = ({ lossless }: Options): fc.Arbitrary<JsonNode> => {
  const atoms: Array<fc.Arbitrary<JsonNode>> = [
    fc.tuple(textArb, marksArb).map(([text, marks]) => withMarks({ type: "text", text }, marks)),
    fc.tuple(textArb, marksArb).map(([text, marks]) => withMarks({ type: "text", text }, marks)),
    atomMarks.map((marks) => withMarks({ type: "hardBreak" }, marks)),
    fc
      .tuple(
        fc
          .array(fc.constantFrom(..."abcé_-19"), { minLength: 1, maxLength: 5 })
          .map((c) => c.join("")),
        fc.option(fc.constantFrom("x", "sub-2", "é"), { nil: null }),
        atomMarks,
      )
      .filter(([path]) => /[^\d]/.test(path))
      .map(([head, tail, marks]) =>
        withMarks(
          { type: "tag", attrs: { path: tail === null ? head : `${head}/${tail}` } },
          marks,
        ),
      ),
    fc
      .tuple(latexArb, atomMarks)
      .map(([latex, marks]) => withMarks({ type: "mathInline", attrs: { latex } }, marks)),
    fc
      .tuple(wordArb, atomMarks)
      .map(([id, marks]) => withMarks({ type: "footnoteRef", attrs: { id } }, marks)),
  ]
  if (lossless) {
    atoms.push(
      fc
        .tuple(
          fc.constantFrom("doc", "task", "user", "channel", "event", "file"),
          fc.option(fc.constantFrom(...UUIDS), { nil: null }),
          fc.option(
            fc.oneof(
              labelArb,
              blockIdArb.filter((id) => id !== null).map((id) => `^${id}`),
            ),
            {
              nil: null,
            },
          ),
          labelArb,
          fc.option(labelArb, { nil: null }),
          atomMarks,
        )
        .map(([targetType, targetId, anchor, title, alias, marks]) =>
          withMarks(
            { type: "wikilink", attrs: { targetType, targetId, anchor, title, alias } },
            marks,
          ),
        ),
      fc
        .tuple(
          fc.constantFrom(...UUIDS),
          fc.constantFrom("user", "doc", "task"),
          fc.option(labelArb, { nil: null }),
          atomMarks,
        )
        .map(([id, type, label, marks]) =>
          withMarks({ type: "mention", attrs: { id, type, label } }, marks),
        ),
    )
  } else {
    // Portable form: an unresolved link whose type the visible text implies.
    atoms.push(
      fc
        .tuple(
          labelArb.filter((title) => !/^[@#]/.test(title) && !/\.[A-Za-z0-9]{1,8}$/.test(title)),
          fc.option(fc.constantFrom("Heading", "^abc1"), { nil: null }),
          fc.option(labelArb, { nil: null }),
        )
        .filter(([title]) => !/^[A-Z][A-Z0-9]{0,9}-\d{1,9}$/.test(title))
        .map(([title, anchor, alias]) => ({
          type: "wikilink",
          attrs: { targetType: "doc", targetId: null, anchor, title, alias },
        })),
    )
  }
  return fc.oneof(...atoms)
}

const inlinesArb = (options: Options, max = 6) =>
  fc.array(inlineArb(options), { minLength: 0, maxLength: max })

const idAttrs = (id: string | null, options: Options) =>
  options.lossless && id !== null ? { id } : {}

const paragraphArb = (options: Options): fc.Arbitrary<JsonNode> =>
  fc.tuple(inlinesArb(options), blockIdArb).map(([content, id]) => ({
    type: "paragraph",
    ...(options.lossless && id !== null ? { attrs: { id } } : {}),
    ...(content.length > 0 ? { content } : {}),
  }))

const leafBlockArb = (options: Options): fc.Arbitrary<JsonNode> => {
  const blocks: Array<fc.Arbitrary<JsonNode>> = [
    paragraphArb(options),
    paragraphArb(options),
    fc
      .tuple(fc.integer({ min: 1, max: 6 }), inlinesArb(options, 4), blockIdArb)
      .map(([level, content, id]) => ({
        type: "heading",
        attrs: { level, ...idAttrs(id, options) },
        ...(content.length > 0 ? { content } : {}),
      })),
    fc
      .tuple(
        fc.option(fc.constantFrom("ts", "mermaid", "c++", "audit-json"), { nil: null }),
        fc.array(fc.constantFrom("a", "```", "  x", "", "~~~", "\t", "$$", "> q"), {
          maxLength: 4,
        }),
        blockIdArb,
      )
      .map(([language, lines, id]) => ({
        type: "codeBlock",
        attrs: { language, ...idAttrs(id, options) },
        ...(lines.length > 0 ? { content: [{ type: "text", text: lines.join("\n") }] } : {}),
      })),
    fc
      .tuple(
        fc.array(fc.constantFrom("x^2", "", "  \\frac{a}{b}", "\\$"), { maxLength: 3 }),
        blockIdArb,
      )
      .map(([lines, id]) => ({
        type: "mathBlock",
        attrs: { latex: lines.join("\n"), ...idAttrs(id, options) },
      })),
    fc.constant({ type: "horizontalRule" }),
    fc
      .tuple(
        fc.constantFrom(...FILES),
        fc.option(labelArb, { nil: null }),
        fc.option(labelArb, { nil: null }),
        fc.option(fc.integer({ min: 1, max: 900 }), { nil: null }),
      )
      .map(([src, alt, title, width]) => ({
        type: "image",
        attrs: {
          src,
          alt,
          title,
          ...(width === null ? {} : { width }),
        },
      })),
    fc.constantFrom(...UUIDS).map((taskId) => ({ type: "taskEmbed", attrs: { taskId } })),
    fc
      .tuple(fc.constantFrom(...UUIDS), labelArb, fc.integer({ min: 0, max: 10_000 }))
      .map(([fileId, name, size]) => ({
        type: "fileAttachment",
        attrs: { fileId, name, size: options.lossless ? size : 0 },
      })),
  ]
  if (options.lossless) {
    blocks.push(
      fc
        .tuple(
          fc.constantFrom("doc", "file", "task"),
          fc.option(fc.constantFrom(...UUIDS), { nil: null }),
          fc.option(fc.constantFrom("^abc", "Intro #1", "h-1"), { nil: null }),
          labelArb,
          blockIdArb,
        )
        .map(([targetType, targetId, anchor, title, id]) => ({
          type: "embed",
          attrs: { targetType, targetId, anchor, title, ...idAttrs(id, options) },
        })),
    )
  }
  return fc.oneof(...blocks)
}

const tableArb = (options: Options): fc.Arbitrary<JsonNode> => {
  const cell = (type: string, align: string | null) =>
    fc.tuple(inlinesArb(options, 3)).map(([content]) => ({
      type,
      ...(align === null ? {} : { attrs: { align } }),
      content: [{ type: "paragraph", ...(content.length > 0 ? { content } : {}) }],
    }))
  const gfm = fc
    .tuple(
      fc.array(fc.constantFrom(null, "left", "center", "right"), { minLength: 1, maxLength: 3 }),
      fc.integer({ min: 0, max: 2 }),
      blockIdArb,
    )
    .chain(([aligns, bodyRows, id]) =>
      fc
        .tuple(
          fc.tuple(...aligns.map((align) => cell("tableHeader", align))),
          fc.array(fc.tuple(...aligns.map((align) => cell("tableCell", align))), {
            minLength: bodyRows,
            maxLength: bodyRows,
          }),
        )
        .map(([header, rows]) => ({
          type: "table",
          ...(options.lossless && id !== null ? { attrs: { id } } : {}),
          content: [header, ...rows].map((cells) => ({ type: "tableRow", content: cells })),
        })),
    )
  if (!options.lossless) return gfm
  // Merged cells, widths and several paragraphs: only lossless mode keeps these.
  const rich = fc
    .tuple(fc.integer({ min: 1, max: 3 }), fc.integer({ min: 1, max: 2 }))
    .chain(([width, height]) =>
      fc.array(
        fc.array(
          fc
            .tuple(
              fc.constantFrom("tableCell", "tableHeader"),
              fc.integer({ min: 1, max: 2 }),
              fc.option(fc.constant([120]), { nil: null }),
              fc.array(paragraphArb(options), { minLength: 1, maxLength: 2 }),
            )
            .map(([type, colspan, colwidth, content]) => ({
              type,
              attrs: { colspan, rowspan: 1, colwidth: colwidth ?? null },
              content,
            })),
          { minLength: width, maxLength: width },
        ),
        { minLength: height, maxLength: height },
      ),
    )
    .map((rows) => ({
      type: "table",
      content: rows.map((cells) => ({ type: "tableRow", content: cells })),
    }))
  return fc.oneof(gfm, rich)
}

const blockArb = (options: Options, depth: number): fc.Arbitrary<JsonNode> => {
  if (depth <= 0) return leafBlockArb(options)
  const blocks = fc.array(blockArb(options, depth - 1), { minLength: 1, maxLength: 3 })
  const item = (type: string) =>
    fc
      .tuple(
        paragraphArb(options),
        fc.array(blockArb(options, depth - 1), { maxLength: 2 }),
        blockIdArb,
        fc.boolean(),
      )
      .map(([head, rest, id, checked]) => ({
        type,
        attrs: { ...idAttrs(id, options), ...(type === "taskItem" ? { checked } : {}) },
        content: [head, ...rest],
      }))
  const list = (type: string, itemType: string) =>
    fc
      .tuple(
        fc.array(item(itemType), { minLength: 1, maxLength: 3 }),
        fc.integer({ min: 0, max: 12 }),
      )
      .map(([content, start]) => ({
        type,
        ...(type === "orderedList" ? { attrs: { start } } : {}),
        content,
      }))
  return fc.oneof(
    { weight: 4, arbitrary: leafBlockArb(options) },
    { weight: 1, arbitrary: tableArb(options) },
    {
      weight: 1,
      arbitrary: fc.tuple(blocks, blockIdArb).map(([content, id]) => ({
        type: "blockquote",
        ...(options.lossless && id !== null ? { attrs: { id } } : {}),
        content,
      })),
    },
    {
      weight: 1,
      arbitrary: fc
        .tuple(
          blocks,
          fc.constantFrom("note", "info", "warning", "faq", "custom-kind"),
          fc.option(labelArb, { nil: null }),
          fc.constantFrom([false, false], [true, false], [true, true]),
          blockIdArb,
        )
        .map(([content, type, title, [foldable, folded], id]) => ({
          type: "callout",
          attrs: { type, title, foldable, folded, ...idAttrs(id, options) },
          content,
        })),
    },
    { weight: 1, arbitrary: list("bulletList", "listItem") },
    { weight: 1, arbitrary: list("orderedList", "listItem") },
    { weight: 1, arbitrary: list("taskList", "taskItem") },
  )
}

const docArb = (options: Options): fc.Arbitrary<JsonNode> =>
  fc
    .tuple(
      fc.array(blockArb(options, 2), { minLength: 1, maxLength: 5 }),
      fc.array(fc.tuple(wordArb, fc.array(blockArb(options, 1), { minLength: 1, maxLength: 2 })), {
        maxLength: 2,
      }),
    )
    .map(([blocks, notes]) => ({
      type: "doc",
      content:
        notes.length > 0
          ? [
              ...blocks,
              {
                type: "footnotes",
                content: notes.map(([id, content]) => ({
                  type: "footnote",
                  attrs: { id },
                  content,
                })),
              },
            ]
          : blocks,
    }))
    // Only documents the server would store.
    .filter((doc) => {
      try {
        normalise(doc)
        return true
      } catch {
        return false
      }
    })

describe("markdown round trip (property)", () => {
  test("lossless: JSON-identical after export and import, Markdown byte-identical on the second pass", () => {
    fc.assert(
      fc.property(docArb({ lossless: true }), (doc) => {
        const markdown = jsonToMarkdown(doc, { mode: "lossless" })
        const back = markdownToJson(markdown)
        expect({ markdown, doc: normalise(back) }).toEqual({ markdown, doc: normalise(doc) })
        expect(jsonToMarkdown(back, { mode: "lossless" })).toBe(markdown)
      }),
      { seed: SEED, numRuns: RUNS },
    )
  }, 60_000)

  test("portable: documents without ids round-trip JSON-identical", () => {
    fc.assert(
      fc.property(docArb({ lossless: false }), (doc) => {
        const markdown = jsonToMarkdown(doc, { mode: "portable" })
        const back = markdownToJson(markdown)
        expect({ markdown, doc: normalise(back) }).toEqual({ markdown, doc: normalise(doc) })
        expect(jsonToMarkdown(back)).toBe(markdown)
      }),
      { seed: SEED, numRuns: RUNS },
    )
  }, 60_000)
})
