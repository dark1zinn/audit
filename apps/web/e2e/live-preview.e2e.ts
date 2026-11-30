import { expect, test, type Page } from "@playwright/test"
import { OWNER_STATE, api, unique } from "./helpers.ts"

test.use({ storageState: OWNER_STATE })

const SPACE_ID = "018f0000-0000-7000-8000-000000000001"

interface CreatedDoc {
  readonly id: string
  readonly title: string
}
interface Anchor {
  readonly anchorId: string
  readonly kind: string
  readonly text: string
}

/** The doc editor of `page`. */
const editorOf = (page: Page) => page.locator(".ProseMirror.rich-text").first()

/**
 * Puts the caret just before (`at: "start"`) or after the first occurrence of `text` in the doc, or
 * next to the first wikilink, through the editor: the arrow keys then move it like a person would.
 */
const placeCaret = (page: Page, target: { text: string; at: "start" | "end" } | "wikilink") =>
  page.evaluate((wanted) => {
    const dom = document.querySelector(".ProseMirror.rich-text") as HTMLElement & {
      editor: {
        state: {
          doc: {
            descendants: (
              f: (
                node: { isText: boolean; text?: string; type: { name: string } },
                pos: number,
              ) => void,
            ) => void
          }
        }
        commands: { focus: () => void; setTextSelection: (pos: number) => void }
      }
    }
    let found: number | null = null
    dom.editor.state.doc.descendants((node, pos) => {
      if (found !== null) return
      if (wanted === "wikilink") {
        if (node.type.name === "wikilink") found = pos
        return
      }
      const index = node.isText ? (node.text ?? "").indexOf(wanted.text) : -1
      if (index >= 0) found = pos + index + (wanted.at === "end" ? wanted.text.length : 0)
    })
    if (found === null) throw new Error("not in the doc")
    dom.editor.commands.focus()
    dom.editor.commands.setTextSelection(found)
  }, target)

/**
 * Where the browser's caret is relative to the revealed marker `text` of `kind`: -1 before it, 1
 * after it, 0 inside it (in the DOM the browser draws the caret from).
 */
const caretSide = (page: Page, kind: string, text: string) =>
  page.evaluate(
    ([markerKind, markerText]) => {
      const marker = [
        ...document.querySelectorAll(`.ProseMirror .live-syntax[data-live-syntax="${markerKind}"]`),
      ].find((element) => element.textContent === markerText)
      if (marker === undefined) throw new Error(`no ${markerText} shown`)
      const selection = window.getSelection()!
      const caret = document.createRange()
      caret.setStart(selection.focusNode!, selection.focusOffset)
      const start = document.createRange()
      start.setStartBefore(marker)
      const end = document.createRange()
      end.setStartAfter(marker)
      if (caret.compareBoundaryPoints(Range.START_TO_START, start) <= 0) return -1
      if (caret.compareBoundaryPoints(Range.START_TO_START, end) >= 0) return 1
      return 0
    },
    [kind, text] as const,
  )

/** The doc as the other page's editor holds it. */
const docJson = (page: Page) =>
  page.evaluate(() =>
    JSON.stringify(
      (
        document.querySelector(".ProseMirror.rich-text") as HTMLElement & {
          editor: { getJSON: () => unknown }
        }
      ).editor.getJSON(),
    ),
  )

test("live preview: syntax on the caret's line is edited by keyboard; another page sees no stray changes", async ({
  page,
  browser,
}) => {
  const target = await api<CreatedDoc>(page.request, "POST", "/api/docs/import", {
    parentId: SPACE_ID,
    title: unique("Preview target"),
    // Headings get ids when linked or edited; written here so the doc has anchors from the start.
    markdown: "# Intro ^intro1\n\n## Plan B ^planb1\n\nText.\n\n## Next steps ^next1\n\nMore.",
  })
  const anchors = await api<Anchor[]>(page.request, "GET", `/api/docs/${target.id}/anchors`)
  const plan = anchors.find((anchor) => anchor.text === "Plan B")
  expect(plan).toBeDefined()
  const source = await api<CreatedDoc>(page.request, "POST", "/api/docs/import", {
    parentId: SPACE_ID,
    title: unique("Preview source"),
    markdown:
      `Some **bold** text and [site](https://example.com) then ` +
      `[[${target.title}#Plan B]]<!--audit:doc:${target.id}#${plan!.anchorId}--> end`,
  })

  await page.goto(`/docs/${source.id}`)
  const editor = editorOf(page)
  await expect(editor).toHaveAttribute("contenteditable", "true")
  const other = await (await browser.newContext({ storageState: OWNER_STATE })).newPage()
  await other.goto(`/docs/${source.id}`)
  await expect(editorOf(other)).toHaveAttribute("contenteditable", "true")
  await expect(editorOf(other).locator("strong")).toHaveText("bold")
  const before = await docJson(other)

  // The caret's line shows its Markdown (as rendered: the wikilink's chip gives way to its source);
  // the other page shows none.
  await placeCaret(page, { text: "bold", at: "end" })
  const paragraph = editor.locator("p").first()
  const visible = { useInnerText: true }
  await expect(paragraph).toContainText("**bold**", visible)
  await expect(paragraph).toContainText("[site](https://example.com)", visible)
  await expect(paragraph).toContainText(`then [[${target.title}#Plan B]] end`, visible)
  await expect(editorOf(other).locator(".live-syntax")).toHaveCount(0)

  // `bold|**`: the caret is drawn before the closing marker; → moves it past, as over text.
  expect(await caretSide(page, "close", "**")).toBe(-1)
  await page.keyboard.press("ArrowRight")
  expect(await caretSide(page, "close", "**")).toBe(1)
  await page.keyboard.press("ArrowLeft")
  expect(await caretSide(page, "close", "**")).toBe(-1)
  await page.keyboard.press("ArrowRight")
  // Moving the caret and showing syntax sent nothing to the other page.
  await page.waitForTimeout(500)
  expect(await docJson(other)).toBe(before)

  // Typing after the `**` is plain text; Backspace there removes the bold.
  await page.keyboard.type("!")
  await expect(editor.locator("strong")).toHaveText("bold")
  await page.keyboard.press("Backspace")
  await page.keyboard.press("Backspace")
  await expect(editor.locator("strong")).toHaveCount(0)
  await expect(editorOf(other).locator("strong")).toHaveCount(0)

  // The link: from the end of its text, → steps into the address.
  await placeCaret(page, { text: "site", at: "end" })
  await page.keyboard.press("ArrowRight")
  const address = page.getByRole("textbox", { name: "Link address" })
  await expect(address).toBeFocused()
  await expect(address).toHaveValue("https://example.com")
  await page.keyboard.press("ControlOrMeta+a")
  await page.keyboard.type("https://example.org/new")
  await page.keyboard.press("Enter")
  await expect(address).toHaveCount(0)
  await expect(editor).toBeFocused()
  await expect(editorOf(other).locator('a.rich-link[href="https://example.org/new"]')).toHaveText(
    "site",
  )

  // The wikilink: → from just before it opens its source, the heading by its text.
  await placeCaret(page, "wikilink")
  await page.keyboard.press("ArrowRight")
  const link = page.getByRole("textbox", { name: "Link source" })
  await expect(link).toBeFocused()
  await expect(link).toHaveValue(`${target.title}#Plan B`)
  await page.keyboard.press("End")
  await page.keyboard.type("|the plan")
  await page.keyboard.press("Enter")
  await expect(link).toHaveCount(0)
  await expect(paragraph).toContainText(`[[${target.title}#Plan B|the plan]] end`, visible)
  await expect(editorOf(other).locator("p").first()).toContainText("the plan")
  const stored = JSON.parse(await docJson(other)) as {
    content: Array<{ content?: Array<{ type: string; attrs?: Record<string, unknown> }> }>
  }
  const wikilink = stored.content[0]?.content?.find((node) => node.type === "wikilink")
  expect(wikilink?.attrs).toMatchObject({
    targetId: target.id,
    anchor: plan!.anchorId,
    alias: "the plan",
  })

  // Leaving the editor hides the syntax.
  await editor.blur()
  await expect(editor.locator(".live-syntax")).toHaveCount(0)
  await other.context().close()
})
