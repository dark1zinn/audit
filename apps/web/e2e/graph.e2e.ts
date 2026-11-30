import { expect, test, type Page } from "@playwright/test"
import { OWNER_STATE, api, randomProjectKey, unique } from "./helpers.ts"
import { requireWebGL2 } from "./support/webgl.ts"

test.use({ storageState: OWNER_STATE })

const SPACE_ID = "018f0000-0000-7000-8000-000000000001"

interface CreatedDoc {
  readonly id: string
  readonly title: string
}

const createDoc = (page: Page, parentId: string, title: string) =>
  api<CreatedDoc>(page.request, "POST", "/api/docs", { parentId, title })

/** A doc made from Markdown; `[[Title]]` links resolve to the docs with those titles. */
const importDoc = (page: Page, parentId: string, title: string, markdown: string) =>
  api<CreatedDoc>(page.request, "POST", "/api/docs/import", { parentId, title, markdown })

const ARROWS = ["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp"] as const

test("the local graph shows the doc's neighbours and opens one from the keyboard", async ({
  page,
}) => {
  const hub = await createDoc(page, SPACE_ID, unique("Graph hub"))
  const near = await importDoc(page, SPACE_ID, unique("Graph near"), `Back to [[${hub.title}]].`)
  await page.goto(`/docs/${hub.id}`)
  await requireWebGL2(page)
  await page.getByRole("tab", { name: "Graph" }).click()

  const graph = page.getByRole("application", { name: `Graph of ${hub.title}` })
  await expect(graph).toHaveAttribute("data-node-count", "2")
  await expect(graph).toHaveAttribute("data-edge-count", "1")
  await expect(page.getByRole("list", { name: "Legend" })).toContainText("Docs 2")

  // Home focuses the root; an arrow key moves to the neighbour; Enter opens it.
  await graph.focus()
  await graph.press("Home")
  await expect(page.getByTestId("graph-focus")).toHaveText(`Doc: ${hub.title}, 1 links`)
  for (const key of ARROWS) {
    await graph.press(key)
    if ((await graph.getAttribute("data-focused")) === near.id) break
  }
  await expect(graph).toHaveAttribute("data-focused", near.id)
  await expect(page.getByTestId("graph-focus")).toHaveText(`Doc: ${near.title}, 1 links`)
  await graph.press("Enter")
  await expect(page).toHaveURL(new RegExp(`/docs/${near.id}$`))

  // Two steps out reaches the doc linking the neighbour.
  const far = await importDoc(page, SPACE_ID, unique("Graph far"), `See [[${near.title}]].`)
  await page.goto(`/docs/${hub.id}`)
  await page.getByRole("tab", { name: "Graph" }).click()
  await expect(graph).toHaveAttribute("data-node-count", "2")
  await page.getByRole("radio", { name: "Links of links" }).click()
  await expect(graph).toHaveAttribute("data-node-count", "3")
  expect(far.id).not.toBe(near.id)
})

test("the project graph lists the project's docs and filters by type", async ({ page }) => {
  const key = randomProjectKey()
  const project = await api<{ id: string }>(page.request, "POST", "/api/projects", {
    key,
    name: unique("Graph project"),
  })
  const first = await createDoc(page, project.id, unique("Project graph one"))
  await importDoc(page, project.id, unique("Project graph two"), `Links [[${first.title}]].`)

  await page.goto(`/p/${key}/board`)
  await requireWebGL2(page)
  await page
    .getByRole("navigation", { name: "Project views" })
    .getByRole("link", { name: "Graph" })
    .click()
  await expect(page).toHaveURL(new RegExp(`/p/${key}/graph`))
  const graph = page.getByRole("application", { name: /^Graph of / })
  await expect(graph).toHaveAttribute("data-node-count", "2")
  await expect(graph).toHaveAttribute("data-edge-count", "1")

  await page.getByRole("checkbox", { name: "Docs" }).click()
  await expect(page.getByText("Nothing to show.")).toBeVisible()
  await expect(page).toHaveURL(/types=/)
  await page.getByRole("checkbox", { name: "Docs" }).click()
  await expect(graph).toHaveAttribute("data-node-count", "2")
})

test("an unlinked mention becomes a wikilink in one click", async ({ page }) => {
  const target = await createDoc(page, SPACE_ID, unique("Quarterly roadmap"))
  const source = await importDoc(
    page,
    SPACE_ID,
    unique("Weekly notes"),
    `We went through the ${target.title.toLowerCase()} today.`,
  )
  await page.goto(`/docs/${target.id}`)
  await page.getByRole("tab", { name: "Links" }).click()

  const unlinked = page.getByRole("region", { name: "Unlinked mentions" })
  await expect(unlinked.getByRole("link", { name: source.title })).toBeVisible()
  await expect(unlinked.locator("mark")).toHaveText(target.title.toLowerCase())
  await unlinked.getByRole("button", { name: `Link the mention in ${source.title}` }).click()

  await expect(unlinked.getByRole("link", { name: source.title })).toHaveCount(0)
  const linked = page.getByRole("region", { name: "Linked mentions" })
  await expect(linked.getByRole("link", { name: source.title })).toBeVisible()

  const response = await page.request.get(`/api/docs/${source.id}/export/md?mode=lossless`)
  expect(await response.text()).toContain(
    `[[${target.title}|${target.title.toLowerCase()}]]<!--audit:doc:${target.id}-->`,
  )
})
