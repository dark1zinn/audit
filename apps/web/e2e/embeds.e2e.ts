import { expect, test } from "@playwright/test"
import { OWNER_STATE, api, randomProjectKey, unique } from "./helpers.ts"

test.use({ storageState: OWNER_STATE })

interface ProjectDetail {
  readonly id: string
}
interface CreatedDoc {
  readonly id: string
  readonly title: string
}
interface DocAnchor {
  readonly anchorId: string
  readonly text: string
}

test("a heading section embedded in another doc shows edits made in the target", async ({
  page,
  browser,
}) => {
  const key = randomProjectKey()
  const project = await api<ProjectDetail>(page.request, "POST", "/api/projects", {
    key,
    name: unique("Embeds project"),
  })
  const target = await api<CreatedDoc>(page.request, "POST", "/api/docs", {
    parentId: project.id,
    title: unique("Embed target"),
  })
  const source = await api<CreatedDoc>(page.request, "POST", "/api/docs", {
    parentId: project.id,
    title: unique("Embed source"),
  })

  // The target: a "Plan" section, then another section the embed must leave out.
  await page.goto(`/p/${key}/docs/${target.id}`)
  const targetEditor = page.locator(".ProseMirror").first()
  await targetEditor.click()
  await page.keyboard.type("## Plan")
  await page.keyboard.press("Enter")
  await page.keyboard.type("First draft")
  await page.keyboard.press("Enter")
  await page.keyboard.type("## Other")
  await page.keyboard.press("Enter")
  await page.keyboard.type("Not embedded")
  // The heading is offered once the saved doc lists it as an anchor.
  await expect
    .poll(
      async () =>
        (
          await api<ReadonlyArray<DocAnchor>>(page.request, "GET", `/api/docs/${target.id}/anchors`)
        ).map((anchor) => anchor.text),
      { timeout: 20_000 },
    )
    .toContain("Plan")

  const reader = await browser.newContext({ storageState: OWNER_STATE })
  try {
    const other = await reader.newPage()
    await other.goto(`/p/${key}/docs/${source.id}`)
    const sourceEditor = other.locator(".ProseMirror").first()
    await sourceEditor.click()
    await other.keyboard.type(`![[${target.title}#Pla`)
    await other.getByRole("list", { name: "Link" }).getByRole("button", { name: /Plan/ }).click()

    const embed = sourceEditor.locator("[data-embed]").first()
    await expect(embed).toContainText("First draft")
    await expect(embed).not.toContainText("Not embedded")
    // The header opens the target at the embedded heading.
    await expect(embed.getByRole("link", { name: `${target.title} › Plan` })).toHaveAttribute(
      "href",
      new RegExp(`^/p/${key}/docs/${target.id}\\?anchor=[\\w-]+$`),
    )

    // An edit in the target shows up in the open embed, without reloading.
    await targetEditor.getByText("First draft", { exact: true }).click()
    await page.keyboard.press("End")
    await page.keyboard.type(" revised")
    await expect(embed).toContainText("First draft revised", { timeout: 30_000 })
  } finally {
    await reader.close()
  }
})
