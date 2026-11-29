import { expect, test, type Locator, type Page } from "@playwright/test"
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

const createProject = async (page: Page) => {
  const key = randomProjectKey()
  const project = await api<ProjectDetail>(page.request, "POST", "/api/projects", {
    key,
    name: unique("Markdown project"),
  })
  return { key, id: project.id }
}

/** Types Markdown the way a person does: line by line, Enter between lines. */
const typeMarkdown = async (page: Page, lines: ReadonlyArray<string>) => {
  for (const [index, line] of lines.entries()) {
    if (index > 0) await page.keyboard.press("Enter")
    if (line !== "") await page.keyboard.type(line, { delay: 10 })
  }
}

/** Headings, lists, a task list, code and a link, as typed into `root`. */
const expectRendered = async (root: Locator, boardPath: string) => {
  await expect(root.locator("h2")).toHaveText("Release notes")
  await expect(root.locator("ul:not([data-type]) > li")).toHaveText(["first", "second"])
  await expect(root.locator('ul[data-type="taskList"] li > div')).toHaveText("follow up")
  await expect(root.locator("strong")).toHaveText("bold")
  await expect(root.locator("pre code")).toHaveText("npm run build")
  const link = root.locator(`a.rich-link[href="${boardPath}"]`)
  await expect(link).toHaveText("the board")
  await expect(link).toBeVisible()
  // Visibly a link: underlined, in the link colour (not the body text colour), with a pointer.
  const style = await link.evaluate((element) => {
    const computed = getComputedStyle(element)
    return {
      underline: computed.textDecorationLine.includes("underline"),
      cursor: computed.cursor,
      differsFromText: computed.color !== getComputedStyle(element.parentElement!).color,
    }
  })
  expect(style).toEqual({ underline: true, cursor: "pointer", differsFromText: true })
  return link
}

const LINES = (boardPath: string) => [
  "## Release notes",
  "- first",
  "second",
  "",
  "[ ] follow up",
  "",
  `Ship it **bold** now, see [the board](${boardPath}) `,
  "```",
  "npm run build",
]

test("Markdown typed in a doc renders as formatting with a clickable link", async ({ page }) => {
  const project = await createProject(page)
  const doc = await api<CreatedDoc>(page.request, "POST", "/api/docs", {
    parentId: project.id,
    title: unique("Typed Markdown"),
  })
  const boardPath = `/p/${project.key}/board`
  await page.goto(`/p/${project.key}/docs/${doc.id}`)
  const editor = page.locator(".ProseMirror.rich-text").first()
  await expect(editor).toHaveAttribute("contenteditable", "true")
  await editor.click()
  await typeMarkdown(page, LINES(boardPath))

  await expectRendered(editor, boardPath)

  // Reading mode: the same rendering, and a click on the link navigates inside the app.
  await page.getByRole("radio", { name: "Read" }).click()
  await expect(editor).toHaveAttribute("contenteditable", "false")
  const link = await expectRendered(editor, boardPath)
  await link.click()
  await expect(page).toHaveURL(new RegExp(`${boardPath}$`))
})

test("Markdown typed in a task description renders after saving", async ({ page }) => {
  const project = await createProject(page)
  const [board] = await api<ReadonlyArray<Board>>(
    page.request,
    "GET",
    `/api/projects/${project.id}/boards`,
  )
  if (board === undefined) throw new Error("project has no board")
  const task = await api<CreatedTask>(page.request, "POST", `/api/boards/${board.id}/tasks`, {
    title: unique("Task with Markdown"),
  })
  const boardPath = `/p/${project.key}/board`
  await page.goto(`/p/${project.key}/t/${taskNumber(task.key)}`)

  await page.getByRole("button", { name: "Add a description…" }).click()
  const editor = page.getByRole("textbox", { name: "Description" })
  await editor.click()
  await typeMarkdown(page, LINES(boardPath))
  await expectRendered(editor, boardPath)
  await page.getByRole("button", { name: "Save description" }).click()

  // The saved description is rendered read-only by the shared renderer.
  await expect(editor).toHaveCount(0)
  const rendered = page.locator(".rich-text", { has: page.locator("h2") }).first()
  const link = await expectRendered(rendered, boardPath)
  await link.click()
  await expect(page).toHaveURL(new RegExp(`${boardPath}$`))
})
