import "../../../test/dom.ts"
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { act, cleanup, fireEvent, within } from "@testing-library/react"
import type { EntityRef } from "@audit/domain/docs/schema"
import type { EntityId } from "@audit/domain/ids"
import type { JsonNode } from "@audit/editor/json"
import { serveApi } from "../../../test/api.ts"
import { renderWithProviders } from "../../../test/render.tsx"
import { docKeys } from "../docs/queries.ts"

// Dynamic: the Lingui macro mock in test/dom.ts must be installed before the import graph loads.
const { MarkdownText, RichText } = await import("./rich-text.tsx")

const text = (value: string, marks?: JsonNode["marks"]): JsonNode =>
  marks === undefined ? { type: "text", text: value } : { type: "text", text: value, marks }
const paragraph = (...content: JsonNode[]): JsonNode => ({ type: "paragraph", content })
const doc = (...content: JsonNode[]): JsonNode => ({ type: "doc", content })
const link = (label: string, href: string) => text(label, [{ type: "link", attrs: { href } }])

const taskId = "00000000-0000-4000-8000-000000000003" as EntityId
const storedImage = "/files/00000000-0000-4000-8000-0000000000aa"

const opened: Array<ReadonlyArray<unknown>> = []
const originalOpen = window.open

beforeEach(() => {
  serveApi(() => undefined)
  opened.length = 0
  window.open = mock((...args: ReadonlyArray<unknown>) => {
    opened.push(args)
    return null
  }) as unknown as typeof window.open
})
afterEach(() => {
  cleanup()
  window.open = originalOpen
})

const render = (node: JsonNode, variant?: "doc" | "compact") =>
  renderWithProviders(<RichText doc={node} {...(variant === undefined ? {} : { variant })} />)

describe("RichText renders the dialect", () => {
  test("blocks become their HTML elements inside a rich-text root", async () => {
    const view = await render(
      doc(
        { type: "heading", attrs: { level: 1 }, content: [text("Plan")] },
        { type: "heading", attrs: { level: 3 }, content: [text("Details")] },
        paragraph(text("Intro")),
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [
                paragraph(text("outer")),
                {
                  type: "bulletList",
                  content: [{ type: "listItem", content: [paragraph(text("inner"))] }],
                },
              ],
            },
          ],
        },
        {
          type: "orderedList",
          attrs: { start: 3 },
          content: [{ type: "listItem", content: [paragraph(text("third"))] }],
        },
        { type: "blockquote", content: [paragraph(text("Quoted"))] },
        { type: "codeBlock", attrs: { language: "ts" }, content: [text("const a = 1")] },
        { type: "horizontalRule" },
      ),
    )
    const root = view.container.querySelector(".rich-text")
    expect(root).not.toBeNull()
    expect(root?.querySelector("h1")?.textContent).toBe("Plan")
    expect(root?.querySelector("h3")?.textContent).toBe("Details")
    expect(root?.querySelector("ul ul li")?.textContent).toBe("inner")
    expect(root?.querySelector("ol")?.getAttribute("start")).toBe("3")
    expect(root?.querySelector("blockquote p")?.textContent).toBe("Quoted")
    expect(root?.querySelector("pre code.language-ts")?.textContent).toBe("const a = 1")
    expect(root?.querySelector("hr")).not.toBeNull()
  })

  test("task lists show read-only checkboxes in the editor's DOM shape", async () => {
    const view = await render(
      doc({
        type: "taskList",
        content: [
          { type: "taskItem", attrs: { checked: true }, content: [paragraph(text("Done"))] },
          { type: "taskItem", attrs: { checked: false }, content: [paragraph(text("Open"))] },
        ],
      }),
    )
    const items = [...view.container.querySelectorAll('ul[data-type="taskList"] > li')]
    expect(items.map((item) => item.getAttribute("data-checked"))).toEqual(["true", "false"])
    const boxes = within(view.container).getAllByRole("checkbox") as HTMLInputElement[]
    expect(boxes.map((box) => [box.checked, box.disabled])).toEqual([
      [true, true],
      [false, true],
    ])
  })

  test("marks, tables, callouts and stored images render; other images do not", async () => {
    const view = await render(
      doc(
        paragraph(
          text("b", [{ type: "bold" }]),
          text("i", [{ type: "italic" }]),
          text("s", [{ type: "strike" }]),
          text("u", [{ type: "underline" }]),
          text("c", [{ type: "code" }]),
          text("h", [{ type: "highlight" }]),
        ),
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [{ type: "tableHeader", content: [paragraph(text("Head"))] }],
            },
            {
              type: "tableRow",
              content: [
                { type: "tableCell", attrs: { colspan: 2 }, content: [paragraph(text("Cell"))] },
              ],
            },
          ],
        },
        { type: "callout", attrs: { type: "warning" }, content: [paragraph(text("Careful"))] },
        { type: "image", attrs: { src: storedImage, alt: "Stored" } },
        { type: "image", attrs: { src: "https://tracker.example/pixel.png", alt: "Remote" } },
      ),
    )
    const root = view.container
    expect(
      ["strong", "em", "s", "u", "code", "mark"].map((tag) => root.querySelector(tag)?.textContent),
    ).toEqual(["b", "i", "s", "u", "c", "h"])
    expect(root.querySelector("table th")?.textContent).toBe("Head")
    expect(root.querySelector("table td")?.getAttribute("colspan")).toBe("2")
    expect(root.querySelector('aside[data-callout][data-type="warning"]')?.textContent).toBe(
      "Careful",
    )
    expect([...root.querySelectorAll("img")].map((img) => img.getAttribute("alt"))).toEqual([
      "Stored",
    ])
  })

  test("a node the renderer does not know keeps its text", async () => {
    const view = await render(doc({ type: "futureBlock", content: [paragraph(text("Kept"))] }))
    expect(view.container.textContent).toBe("Kept")
  })

  test("a task mention renders a link to the task", async () => {
    const ref: EntityRef = {
      id: taskId,
      type: "task",
      title: "Fix login",
      key: "KEY-3",
      projectKey: "KEY",
      number: 3,
      restricted: false,
      deleted: false,
    }
    const view = await renderWithProviders(
      <RichText doc={doc(paragraph({ type: "mention", attrs: { id: taskId, type: "task" } }))} />,
      { seed: (queryClient) => queryClient.setQueryData(docKeys.entity(taskId), ref) },
    )
    const chip = await view.findByRole("link", { name: "Fix login" })
    expect(chip.getAttribute("href")).toBe("/p/KEY/t/3")
  })

  test("the compact variant is marked for chat and shows embeds as chips, not cards", async () => {
    const view = await render(doc({ type: "taskEmbed", attrs: { taskId } }), "compact")
    expect(view.container.querySelector(".rich-text.rich-text-compact")).not.toBeNull()
    expect(view.container.querySelector(".rounded-md.border")).toBeNull()
  })
})

describe("RichText links", () => {
  test("an external link is a visible link that opens in a new tab without the opener", async () => {
    const view = await render(doc(paragraph(link("Docs", "https://example.com/guide"))))
    const anchor = view.getByRole("link", { name: "Docs" })
    expect(anchor.className).toContain("rich-link")
    expect(anchor.getAttribute("href")).toBe("https://example.com/guide")
    expect(anchor.getAttribute("target")).toBe("_blank")
    expect(anchor.getAttribute("rel")).toBe("noopener noreferrer")
  })

  test("an app link navigates inside the app", async () => {
    const view = await render(doc(paragraph(link("Board", "/p/ENG/board?view=list"))))
    const anchor = view.getByRole("link", { name: "Board" })
    expect(anchor.getAttribute("target")).toBeNull()
    await act(async () => void fireEvent.click(anchor))
    expect(view.router.state.location.pathname).toBe("/p/ENG/board")
    expect(view.router.state.location.searchStr).toBe("?view=list")
    expect(opened).toEqual([])
  })

  test("a link to this app's full URL is an app link too", async () => {
    const view = await render(doc(paragraph(link("Task", `${window.location.origin}/p/ENG/t/4`))))
    expect(view.getByRole("link", { name: "Task" }).getAttribute("href")).toBe("/p/ENG/t/4")
  })

  test("Ctrl-click on an app link is left to the browser", async () => {
    const view = await render(doc(paragraph(link("Board", "/p/ENG/board"))))
    const anchor = view.getByRole("link", { name: "Board" })
    const event = new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true })
    await act(async () => void anchor.dispatchEvent(event))
    expect(view.router.state.location.pathname).toBe("/")
  })

  test("mailto links hand off to the system, not a new tab", async () => {
    const view = await render(doc(paragraph(link("Mail", "mailto:ops@example.com"))))
    expect(view.getByRole("link", { name: "Mail" }).getAttribute("target")).toBeNull()
  })

  test("unsafe destinations render as plain text", async () => {
    const view = await render(
      doc(
        paragraph(
          link("script", "javascript:alert(1)"),
          text(" "),
          link("other host", "//evil.example/x"),
        ),
      ),
    )
    expect(view.queryAllByRole("link")).toEqual([])
    expect(view.container.textContent).toBe("script other host")
  })
})

describe("MarkdownText", () => {
  test("Markdown from the assistant renders as rich text with working links", async () => {
    const view = await renderWithProviders(
      <MarkdownText
        markdown={
          "## Summary\n\n- **Ship** the fix\n- `audit` 2.1\n- See [the guide](https://example.com/g) and [the board](/p/ENG/board)\n"
        }
      />,
    )
    const root = view.container.querySelector(".rich-text-compact")
    expect(root?.querySelector("h2")?.textContent).toBe("Summary")
    expect(root?.querySelector("li strong")?.textContent).toBe("Ship")
    expect(root?.querySelector("li code")?.textContent).toBe("audit")
    const external = view.getByRole("link", { name: "the guide" })
    expect(external.getAttribute("href")).toBe("https://example.com/g")
    expect(external.getAttribute("target")).toBe("_blank")
    expect(view.getByRole("link", { name: "the board" }).getAttribute("href")).toBe("/p/ENG/board")
  })
})
