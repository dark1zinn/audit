import { type APIRequestContext, expect, test } from "@playwright/test"
import { BASE_URL, OWNER_STATE, api, unique } from "./helpers.ts"

test.use({ storageState: OWNER_STATE })

const SPACE_ID = "018f0000-0000-7000-8000-000000000001"

/** Admin → Workspace → Editor; the endpoint answers 204, so not through `api`. */
const setWorkspaceSourceMode = async (request: APIRequestContext, sourceMode: boolean) => {
  const response = await request.patch("/api/admin/editor", {
    data: { sourceMode },
    headers: { origin: BASE_URL },
  })
  expect(response.status()).toBe(204)
}

interface CreatedDoc {
  readonly id: string
  readonly title: string
}

test("source mode edits the doc's Markdown and returns to live preview when the workspace turns it off", async ({
  page,
}) => {
  await setWorkspaceSourceMode(page.request, true)
  try {
    await api(page.request, "PATCH", "/api/me/editor", { sourceMode: true, vimKeys: false })
    const doc = await api<CreatedDoc>(page.request, "POST", "/api/docs/import", {
      parentId: SPACE_ID,
      title: unique("Source mode"),
      markdown: "# Plan\n\nFirst **bold** line.",
    })

    await page.goto(`/docs/${doc.id}`)
    await expect(page.locator(".ProseMirror").first()).toContainText("First bold line.")
    await page.getByRole("radio", { name: "Source" }).click()

    const source = page.getByTestId("source-editor").locator(".cm-content")
    await expect(source).toContainText("First **bold** line.")
    await source.click()
    await page.keyboard.press("ControlOrMeta+End")
    await page.keyboard.press("Enter")
    await page.keyboard.press("Enter")
    await page.keyboard.type("Added in *source* mode")
    // Saved after the pause: the stored doc (written after the collab store's debounce) has it.
    await expect
      .poll(async () => (await page.request.get(`/api/docs/${doc.id}/export/md`)).text(), {
        timeout: 30_000,
      })
      .toContain("Added in *source* mode")

    // Entering source mode saved a version first.
    const versions = await api<ReadonlyArray<{ readonly label: string | null }>>(
      page.request,
      "GET",
      `/api/docs/${doc.id}/versions`,
    )
    expect(versions.some((version) => version.label === "Before source mode")).toBe(true)

    // Live preview shows the edit, formatted.
    await page.getByRole("radio", { name: "Edit" }).click()
    const editor = page.locator(".ProseMirror").first()
    await expect(editor).toContainText("Added in source mode")
    await expect(editor.locator("em", { hasText: "source" })).toBeVisible()

    // Back in source mode, then the admin turns the workspace switch off: the tab returns to
    // live preview and the toggle disappears.
    await page.getByRole("radio", { name: "Source" }).click()
    await expect(source).toContainText("Added in *source* mode")
    await setWorkspaceSourceMode(page.request, false)
    await expect(page.getByTestId("source-editor")).toHaveCount(0)
    await expect(page.getByRole("radio", { name: "Source" })).toHaveCount(0)
    await expect(page.locator(".ProseMirror").first()).toContainText("Added in source mode")
  } finally {
    await setWorkspaceSourceMode(page.request, false)
  }
})

test("edits that cannot be saved yet are kept across leaving source mode and saved on Retry", async ({
  page,
}) => {
  await setWorkspaceSourceMode(page.request, true)
  try {
    await api(page.request, "PATCH", "/api/me/editor", { sourceMode: true, vimKeys: false })
    const doc = await api<CreatedDoc>(page.request, "POST", "/api/docs/import", {
      parentId: SPACE_ID,
      title: unique("Kept edits"),
      markdown: "Kept line.",
    })
    // The version taken before the first source-mode write fails.
    const versions = `**/api/docs/${doc.id}/versions`
    await page.route(versions, (route) =>
      route.request().method() === "POST" ? route.abort() : route.continue(),
    )

    await page.goto(`/docs/${doc.id}`)
    await expect(page.locator(".ProseMirror").first()).toContainText("Kept line.")
    await page.getByRole("radio", { name: "Source" }).click()
    const source = page.getByTestId("source-editor").locator(".cm-content")
    await expect(source).toContainText("Kept line.")
    await source.click()
    await page.keyboard.press("ControlOrMeta+End")
    await page.keyboard.press("Enter")
    await page.keyboard.press("Enter")
    await page.keyboard.type("Not lost")
    await expect(page.getByRole("button", { name: "Copy the text" })).toBeVisible()

    // Leaving source mode keeps them, and says so.
    await page.getByRole("radio", { name: "Edit" }).click()
    await expect(page.getByText(/source-mode changes are (not|still not) saved/)).toBeVisible()
    await expect(page.locator(".ProseMirror").first()).not.toContainText("Not lost")
    // Kept across a reload too.
    await page.reload()
    await expect(page.getByText(/source-mode changes are (not|still not) saved/)).toBeVisible()

    await page.unroute(versions)
    await page.getByRole("button", { name: "Retry" }).click()
    await expect(page.locator(".ProseMirror").first()).toContainText("Not lost")
    await expect(page.getByText(/source-mode changes are (not|still not) saved/)).toHaveCount(0)
  } finally {
    await setWorkspaceSourceMode(page.request, false)
  }
})
