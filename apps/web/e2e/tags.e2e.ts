import { expect, test } from "@playwright/test"
import { api, randomProjectKey, taskNumber, unique } from "./helpers.ts"

interface ProjectDetail {
  readonly id: string
  readonly key: string
}
interface Board {
  readonly id: string
}
interface CreatedTask {
  readonly id: string
  readonly key: string
}
interface CreatedDoc {
  readonly id: string
}

test("a doc and a task tagged by hand open from the tag, and the board filters by it", async ({
  page,
}) => {
  const key = randomProjectKey()
  const project = await api<ProjectDetail>(page.request, "POST", "/api/projects", {
    key,
    name: unique("Tag project"),
  })
  const [board] = await api<ReadonlyArray<Board>>(
    page.request,
    "GET",
    `/api/projects/${project.id}/boards`,
  )
  if (board === undefined) throw new Error("project has no board")
  const taggedTitle = unique("Tagged task")
  const otherTitle = unique("Untagged task")
  const tagged = await api<CreatedTask>(page.request, "POST", `/api/boards/${board.id}/tasks`, {
    title: taggedTitle,
  })
  await api<CreatedTask>(page.request, "POST", `/api/boards/${board.id}/tasks`, {
    title: otherTitle,
  })
  const docTitle = unique("Tagged doc")
  const doc = await api<CreatedDoc>(page.request, "POST", "/api/docs", {
    parentId: project.id,
    title: docTitle,
  })
  const area = `e2e${Date.now().toString(36)}`

  // The task: the tag field adds the parent tag.
  await page.goto(`/p/${key}/t/${taskNumber(tagged.key)}`)
  const field = page.getByPlaceholder("Add tag, e.g. area/sub")
  await field.fill(area)
  await field.press("Enter")
  await expect(page.getByRole("list", { name: "Task tags" }).getByRole("link")).toHaveText(
    `#${area}`,
  )

  // The doc: typing #Area/Plan and a space makes a tag chip, saved with the doc.
  await page.goto(`/p/${key}/docs/${doc.id}`)
  const body = page.locator(".ProseMirror").first()
  await body.click()
  await page.keyboard.type(`Plan for #${area.toUpperCase()}/Plan `)
  await expect(body.locator(`[data-tag][data-path="${area}/plan"]`)).toHaveText(`#${area}/plan`)
  // The autocomplete offers the tag the task carries; Enter takes the highlighted one.
  await page.keyboard.type(`and #${area.slice(0, -2)}`)
  const menu = page.getByRole("list", { name: "Tags", exact: true })
  await expect(menu.getByRole("button").first()).toHaveText(`#${area}`)
  await page.keyboard.press("Enter")
  await expect(body.locator(`[data-tag][data-path="${area}"]`)).toHaveText(`#${area}`)

  // The tag view lists both once the doc is stored (saves are debounced).
  await expect(async () => {
    await page.goto(`/tags?tag=${area}`)
    await expect(page.getByRole("link", { name: docTitle, exact: true })).toBeVisible({
      timeout: 2000,
    })
  }).toPass({ timeout: 20_000 })
  await expect(page.getByRole("link", { name: taggedTitle, exact: true })).toBeVisible()
  const tree = page.getByRole("navigation", { name: "Tags" })
  await expect(tree.getByRole("link", { name: new RegExp(`#${area}`) }).first()).toHaveAttribute(
    "aria-current",
    "page",
  )
  await page.getByRole("link", { name: docTitle, exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`/docs/${doc.id}`))

  // The board's tag filter keeps only the tagged task, and stays in the URL.
  await page.goto(`/p/${key}/board`)
  await expect(page.getByRole("button", { name: otherTitle, exact: true })).toBeVisible()
  const filters = page.getByRole("button", { name: "Filters", exact: true })
  if (await filters.isVisible()) await filters.click()
  const tagFilter = page.getByRole("combobox", { name: "Tag", exact: true })
  await tagFilter.fill(area)
  await tagFilter.press("Enter")
  await expect(page).toHaveURL(new RegExp(`tag=${area}`))
  await expect(page.getByRole("button", { name: taggedTitle, exact: true })).toBeVisible()
  await expect(page.getByRole("button", { name: otherTitle, exact: true })).toHaveCount(0)
})
