import { expect, test, type Page } from "@playwright/test"
import { OWNER_STATE, api, randomProjectKey, unique } from "./helpers.ts"

test.use({ storageState: OWNER_STATE })

interface ProjectDetail {
  readonly id: string
  readonly key: string
}
interface CreatedDoc {
  readonly id: string
  readonly title: string
}
interface Anchor {
  readonly anchorId: string
  readonly kind: "heading" | "block"
  readonly text: string
}

/** The heading anchors the server has stored for a doc (written when the collab state is saved). */
const headings = async (page: Page, docId: string) =>
  (await api<ReadonlyArray<Anchor>>(page.request, "GET", `/api/docs/${docId}/anchors`)).filter(
    (anchor) => anchor.kind === "heading",
  )

test("a heading wikilink follows renames, and opens its doc scrolled to the heading", async ({
  page,
}) => {
  const key = randomProjectKey()
  const project = await api<ProjectDetail>(page.request, "POST", "/api/projects", {
    key,
    name: unique("Links project"),
  })
  const target = await api<CreatedDoc>(page.request, "POST", "/api/docs", {
    parentId: project.id,
    title: unique("Link target"),
  })
  const source = await api<CreatedDoc>(page.request, "POST", "/api/docs", {
    parentId: project.id,
    title: unique("Link source"),
  })
  const targetPath = `/p/${key}/docs/${target.id}`
  const heading = unique("Target heading")

  // Doc A: enough lines above the heading that it starts out of view.
  await page.goto(targetPath)
  const targetEditor = page.locator(".ProseMirror").first()
  await expect(targetEditor).toBeVisible()
  await targetEditor.click()
  for (let line = 1; line <= 60; line++) {
    await page.keyboard.type(`Filler line ${line}`)
    await page.keyboard.press("Enter")
  }
  await page.keyboard.type(`# ${heading}`)
  await expect(targetEditor.getByRole("heading", { name: heading })).toBeVisible()
  await expect
    .poll(async () => (await headings(page, target.id)).map((anchor) => anchor.text), {
      timeout: 20_000,
    })
    .toEqual([heading])
  const [stored] = await headings(page, target.id)
  if (stored === undefined) throw new Error("the heading anchor was not stored")

  // Doc B links the heading through the picker.
  await page.goto(`/p/${key}/docs/${source.id}`)
  const sourceEditor = page.locator(".ProseMirror").first()
  await expect(sourceEditor).toBeVisible()
  await sourceEditor.click()
  await page.keyboard.type(`See [[${target.title}#${heading}`)
  await page
    .getByRole("list", { name: "Link", exact: true })
    .getByRole("button", { name: heading })
    .first()
    .click()
  const chip = sourceEditor.locator("a[data-link-chip]").first()
  await expect(chip).toHaveText(`${target.title} › ${heading}`)

  // Rename A and edit its heading.
  const renamed = unique("Renamed target")
  await api(page.request, "POST", `/api/docs/${target.id}/rename`, { title: renamed })
  const editedHeading = `${heading} edited`
  await page.goto(targetPath)
  const headingNode = page.locator(".ProseMirror").first().getByRole("heading", { name: heading })
  await headingNode.click()
  await page.keyboard.press("End")
  await page.keyboard.type(" edited")
  await expect
    .poll(async () => (await headings(page, target.id)).map((anchor) => anchor.text), {
      timeout: 20_000,
    })
    .toEqual([editedHeading])

  // B shows the live title and heading text; clicking opens A at the heading.
  await page.goto(`/p/${key}/docs/${source.id}`)
  const liveChip = page.locator(".ProseMirror").first().locator("a[data-link-chip]").first()
  await expect(liveChip).toHaveText(`${renamed} › ${editedHeading}`)

  const opened = page.waitForURL(
    (url) => url.pathname === targetPath && url.searchParams.get("anchor") === stored.anchorId,
  )
  await liveChip.click()
  await opened
  await expect(
    page.locator(".ProseMirror").first().getByRole("heading", { name: editedHeading }),
  ).toBeInViewport()
})
