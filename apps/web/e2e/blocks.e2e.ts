import { expect, test, type Page } from "@playwright/test"
import { api, randomProjectKey, unique } from "./helpers.ts"

interface ProjectDetail {
  readonly id: string
}
interface CreatedDoc {
  readonly id: string
}

declare global {
  interface Window {
    __xss?: number
  }
}

const openNewDoc = async (page: Page) => {
  const key = randomProjectKey()
  const project = await api<ProjectDetail>(page.request, "POST", "/api/projects", {
    key,
    name: unique("Blocks project"),
  })
  const doc = await api<CreatedDoc>(page.request, "POST", "/api/docs", {
    parentId: project.id,
    title: unique("Math and diagrams"),
  })
  await page.goto(`/p/${key}/docs/${doc.id}`)
  const editor = page.locator(".ProseMirror.rich-text").first()
  await expect(editor).toHaveAttribute("contenteditable", "true")
  await editor.click()
  return editor
}

test("typed $$ math and a mermaid block render, and a hostile diagram stays inert", async ({
  page,
}) => {
  const editor = await openNewDoc(page)

  // Display math: `$$` and Enter opens the TeX source; Ctrl+Enter renders it with KaTeX.
  await page.keyboard.type("$$", { delay: 10 })
  await page.keyboard.press("Enter")
  const source = page.getByRole("textbox", { name: "Formula (TeX)" })
  await expect(source).toBeFocused()
  await source.pressSequentially("\\int_0^1 x^2\\,dx = \\frac{1}{3}", { delay: 5 })
  await source.press("Control+Enter")
  await expect(editor.locator(".math-block .katex-display")).toBeVisible()

  // Inline math in a sentence.
  await page.keyboard.type("Area is $\\pi r^2$ today", { delay: 10 })
  await expect(editor.locator(".math-inline .katex")).toBeVisible()

  // A Mermaid block whose labels, link and directive try to run script and loosen security.
  await page.keyboard.press("Enter")
  await page.keyboard.type("```mermaid", { delay: 10 })
  await page.keyboard.press("Enter")
  const lines = [
    '%%{init: {"securityLevel": "loose", "flowchart": {"htmlLabels": true}, "themeCSS": ".node rect { fill: url(https://evil.example/x.png) }"}}%%',
    "graph TD",
    '  A["<img src=x onerror=window.__xss=1>"] --> B[Done]',
    '  click A href "javascript:window.__xss=2"',
  ]
  for (const [index, line] of lines.entries()) {
    if (index > 0) await page.keyboard.press("Enter")
    await page.keyboard.type(line, { delay: 2 })
  }
  // Editing shows the source; "Show diagram" leaves the block and draws it.
  await page.getByRole("button", { name: "Show diagram" }).click()
  const diagram = editor.locator(".mermaid-preview .mermaid-diagram svg")
  await expect(diagram).toBeVisible({ timeout: 15_000 })
  await expect(diagram).toContainText("Done")
  await expect(editor.locator("pre.mermaid-source-hidden")).toBeHidden()

  const inert = async () => {
    expect(await page.evaluate(() => window.__xss)).toBeUndefined()
    await expect(page.locator(".rich-text img")).toHaveCount(0)
    await expect(diagram.locator("foreignObject, a, script, image")).toHaveCount(0)
    const styles = await diagram.locator("style").allTextContents()
    expect(styles.join("\n")).not.toContain("evil.example")
    const handlers = await diagram.evaluate((svg) =>
      [...svg.querySelectorAll("*")].flatMap((element) =>
        [...element.attributes]
          .map((attribute) => attribute.name)
          .filter((name) => name.startsWith("on")),
      ),
    )
    expect(handlers).toEqual([])
  }
  await inert()

  // The diagram's source comes back on demand.
  await page.getByRole("button", { name: "Edit diagram source" }).click()
  await expect(editor.locator("pre code")).toContainText("graph TD")
  await page.getByRole("button", { name: "Show diagram" }).click()
  await expect(diagram).toBeVisible()

  // Reading mode renders the same, read-only.
  await page.getByRole("radio", { name: "Read" }).click()
  await expect(editor).toHaveAttribute("contenteditable", "false")
  await expect(editor.locator(".math-block .katex-display")).toBeVisible()
  await expect(editor.locator(".math-inline .katex")).toBeVisible()
  await expect(diagram).toBeVisible()
  await expect(page.getByRole("button", { name: "Edit diagram source" })).toHaveCount(0)
  await inert()
})

test("a heading's fold toggle sits in the gutter, outside the heading's name, and works by keyboard", async ({
  page,
}) => {
  const editor = await openNewDoc(page)
  await page.keyboard.type("## Risks", { delay: 10 })
  await page.keyboard.press("Enter")
  await page.keyboard.type("risk one", { delay: 10 })

  const heading = editor.getByRole("heading", { name: "Risks", exact: true })
  await expect(heading).toBeVisible()
  const body = editor.getByText("risk one", { exact: true })
  // Editing: Ctrl+Shift+[ folds the section around the caret, Ctrl+Shift+] unfolds it.
  await page.keyboard.press("Control+Shift+BracketLeft")
  await expect(body).toBeHidden()
  await page.keyboard.press("Control+Shift+BracketRight")
  await expect(body).toBeVisible()
  // Folding left the caret on the heading; off its line, live preview draws it without `##`.
  await page.keyboard.press("ArrowDown")
  // The toggle is drawn beside the heading, in the gutter.
  const toggle = editor.getByRole("button", { name: "Fold Risks", exact: true })
  const [toggleBox, headingBox] = await Promise.all([toggle.boundingBox(), heading.boundingBox()])
  if (toggleBox === null || headingBox === null) throw new Error("toggle or heading not laid out")
  expect(toggleBox.x + toggleBox.width).toBeLessThanOrEqual(headingBox.x)
  expect(toggleBox.y).toBeGreaterThanOrEqual(headingBox.y - 1)
  expect(toggleBox.y).toBeLessThan(headingBox.y + headingBox.height)

  // Reading mode: Tab reaches the toggle, and Enter folds the section.
  await page.getByRole("radio", { name: "Read" }).click()
  await expect(editor).toHaveAttribute("contenteditable", "false")
  await expect(heading).toBeVisible()
  for (let step = 0; step < 20; step += 1) {
    if (await toggle.evaluate((element) => element === document.activeElement)) break
    await page.keyboard.press("Tab")
  }
  await expect(toggle).toBeFocused()
  await page.keyboard.press("Enter")
  await expect(editor.getByRole("button", { name: "Unfold Risks", exact: true })).toHaveAttribute(
    "aria-expanded",
    "false",
  )
  await expect(body).toBeHidden()
})
