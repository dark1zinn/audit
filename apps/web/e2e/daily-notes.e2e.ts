import { expect, test, type Browser } from "@playwright/test"
import { OWNER_STATE, api, unique } from "./helpers.ts"

test.use({ storageState: OWNER_STATE })

interface CreatedDoc {
  readonly id: string
  readonly title: string
  readonly parentId: string
}

const MEMBER_PASSWORD = "a member password 123"

/** Invites a member through the admin console and signs them in in a fresh browser context. */
const newMember = async (owner: import("@playwright/test").Page, browser: Browser) => {
  const email = `${unique("daily").replaceAll(" ", ".")}@e2e.test`
  await owner.goto("/admin/invites")
  await owner.getByLabel("Email", { exact: true }).fill(email)
  await owner.getByRole("button", { name: "Create invite", exact: true }).click()
  const inviteUrl = await owner.getByLabel("Invite link", { exact: true }).inputValue()
  const context = await browser.newContext()
  const guest = await context.newPage()
  await guest.goto(inviteUrl)
  const name = unique("Dana Daily")
  await guest.getByLabel("Your name", { exact: true }).fill(name)
  await guest.getByLabel("Password", { exact: true }).fill(MEMBER_PASSWORD)
  await guest.getByRole("button", { name: "Create account and join", exact: true }).click()
  await expect(guest).toHaveURL(/\/$/)
  return { context, page: guest, name }
}

test("Ctrl/Cmd+Shift+D opens today's private daily note", async ({ page, browser }) => {
  await page.goto("/docs")
  await expect(page.getByRole("button", { name: "New document" }).first()).toBeVisible()
  await page.locator("body").press("ControlOrMeta+Shift+D")
  await expect(page).toHaveURL(/\/docs\/[0-9a-f-]{36}/)
  const id = /\/docs\/([0-9a-f-]{36})/.exec(page.url())?.[1] ?? ""
  const title = page.getByRole("textbox", { name: /title/i }).first()
  await expect(title).toHaveValue(/^\d{4}-\d{2}-\d{2}$/)
  await expect(page.getByText("Your tasks due this day", { exact: true })).toBeVisible()
  await expect(page.locator(".ProseMirror").first()).toContainText("Focus")

  // The same day opens the same note.
  await page.goto("/calendar")
  await page.getByRole("button", { name: /^Daily note for / }).click()
  await expect(page).toHaveURL(new RegExp(`/docs/${id}`))

  // Another member cannot see it.
  const member = await newMember(page, browser)
  try {
    const response = await member.page.request.get(`/api/docs/${id}`)
    expect(response.status()).toBe(404)
    const mine = await api<CreatedDoc>(member.page.request, "POST", "/api/docs/daily", {
      date: "2026-01-02",
    })
    // Nor can the owner, a workspace admin, see the member's note without the recorded read.
    expect((await page.request.get(`/api/docs/${mine.id}`)).status()).toBe(404)
    expect((await page.request.get(`/api/docs/${mine.id}/admin-read`)).status()).toBe(200)
  } finally {
    await member.context.close()
  }
})

test("an owner opens a member's personal note read-only from the members page", async ({
  page,
  browser,
}) => {
  const member = await newMember(page, browser)
  const note = await api<CreatedDoc>(member.page.request, "POST", "/api/docs/daily", {
    date: "2026-02-03",
  }).finally(() => member.context.close())

  await page.goto("/admin/members")
  await page.getByRole("button", { name: `Actions for ${member.name}`, exact: true }).click()
  await page.getByRole("menuitem", { name: "Open personal notes", exact: true }).click()
  const picker = page.getByRole("dialog")
  await expect(picker.getByRole("listitem")).toHaveCount(1)
  await picker.getByRole("link", { name: "2026-02-03", exact: true }).click()

  await expect(page).toHaveURL(new RegExp(`/admin/docs/${note.id}$`))
  await expect(
    page.getByText("You are reading this personal note as an administrator. Access is logged.", {
      exact: true,
    }),
  ).toBeVisible()
  // The note is shown by the read-only renderer: its content, and nothing editable.
  const main = page.getByRole("main")
  await expect(main.locator(".rich-text").getByRole("heading", { name: "Focus" })).toBeVisible()
  await expect(main.locator("[contenteditable='true']")).toHaveCount(0)
})
