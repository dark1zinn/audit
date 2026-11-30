import { expect, test } from "@playwright/test"
import { OWNER_STATE, api, unique } from "./helpers.ts"

test.use({ storageState: OWNER_STATE })

const SPACE_ID = "018f0000-0000-7000-8000-000000000001"

interface CreatedDoc {
  readonly id: string
  readonly title: string
}

/**
 * Ten random letters, so the fuzzy and trigram matches of other docs (repeated runs included) never
 * find the doc a step looks for, nor anything for a doc that does not exist yet.
 */
const randomWord = () =>
  Array.from({ length: 10 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join(
    "",
  )

test("the quick switcher opens docs by title and heading, and creates missing ones", async ({
  page,
}) => {
  const tag = randomWord()
  const start = await api<CreatedDoc>(page.request, "POST", "/api/docs", {
    parentId: SPACE_ID,
    title: unique("Switcher start"),
  })
  const target = await api<CreatedDoc>(page.request, "POST", "/api/docs", {
    parentId: SPACE_ID,
    title: `Switcher target ${tag}`,
  })
  const withHeading = await api<CreatedDoc>(page.request, "POST", "/api/docs/import", {
    parentId: SPACE_ID,
    title: unique("Switcher notes"),
    markdown: `# Intro\n\nText.\n\n## Forecast ${tag}\n\nMore text.`,
  })

  await page.goto(`/docs/${start.id}`)
  await expect(page.locator(".ProseMirror").first()).toBeVisible()
  const tabs = page.getByRole("navigation", { name: "Open documents" })

  // Enter opens the match in the current tab.
  await page.keyboard.press("ControlOrMeta+o")
  const input = page.getByRole("combobox", { name: "Find a document" })
  await input.fill(`target ${tag}`)
  await expect(
    page.getByRole("option", { name: new RegExp(`Switcher target ${tag}`) }),
  ).toBeVisible()
  await input.press("Enter")
  await expect(page).toHaveURL(new RegExp(`/docs/${target.id}`))
  await expect(tabs.getByRole("link", { name: target.title })).toBeVisible()
  await expect(tabs.getByRole("link", { name: start.title })).toHaveCount(0)

  // Ctrl/⌘+Enter opens a heading match in a new tab, scrolled to the heading.
  await page.keyboard.press("ControlOrMeta+o")
  await input.fill(`forecast ${tag}`)
  await expect(page.getByRole("option", { name: new RegExp(`Forecast ${tag}`) })).toBeVisible()
  await input.press("ControlOrMeta+Enter")
  await expect(page).toHaveURL(new RegExp(`/docs/${withHeading.id}`))
  await expect(tabs.getByRole("link", { name: target.title })).toBeVisible()
  await expect(tabs.getByRole("link", { name: withHeading.title })).toBeVisible()
  await expect(page).not.toHaveURL(/heading=/)

  // A query that matches nothing offers to create the doc.
  const missing = `Fresh ${randomWord()}`
  await page.keyboard.press("ControlOrMeta+o")
  await input.fill(missing)
  const create = page.getByRole("option", { name: `Create doc “${missing}”` })
  await expect(create).toBeVisible()
  await input.press("Enter")
  await expect(page.getByRole("dialog")).toHaveCount(0)
  await expect(tabs.getByRole("link", { name: missing })).toBeVisible()
})

test("the quick switcher is listed in the shortcuts help", async ({ page }) => {
  await page.goto("/docs")
  await expect(page.getByRole("button", { name: "New document" }).first()).toBeVisible()
  await page.locator("body").press("?")
  await expect(
    page.getByText("Quick switcher: open a doc by title, alias or heading", { exact: true }),
  ).toBeVisible()
})
