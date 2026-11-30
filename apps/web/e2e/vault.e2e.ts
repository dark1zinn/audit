import { readFile } from "node:fs/promises"
import { expect, test } from "@playwright/test"
import { api, randomProjectKey, unique } from "./helpers.ts"
import { storedZip, zipEntryNames } from "./support/zip.ts"

interface ProjectDetail {
  readonly id: string
  readonly key: string
}

/** A 1×1 transparent PNG. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
)

test("a vault zip imports with a report, its links open their docs, and a folder exports as a vault", async ({
  page,
}) => {
  const key = randomProjectKey()
  await api<ProjectDetail>(page.request, "POST", "/api/projects", {
    key,
    name: unique("Vault project"),
  })
  const vault = unique("Garden")
  const zip = storedZip({
    [`${vault}/A.md`]: "See [[B]] and [[B#Heading]].\n\n![[pic.png]]\n",
    [`${vault}/folder/B.md`]: "# Heading\n\nBody of B.\n",
    [`${vault}/pic.png`]: PNG,
  })

  // Import from the project's docs tree.
  await page.goto(`/p/${key}/docs`)
  await page.getByRole("button", { name: "Vault import and export" }).click()
  await page.getByRole("menuitem", { name: "Import vault…" }).click()
  const dialog = page.getByRole("dialog", { name: "Import vault" })
  await dialog
    .locator('input[type="file"]')
    .setInputFiles({ name: `${vault}.zip`, mimeType: "application/zip", buffer: zip })
  await dialog.getByRole("button", { name: "Import", exact: true }).click()

  // The report: both notes, every link resolved, nothing to list.
  await expect(dialog.getByText(`Imported “${vault}”.`)).toBeVisible({ timeout: 30_000 })
  await expect(dialog.getByLabel("Notes: 2")).toBeVisible()
  await expect(dialog.getByLabel("Attachments: 1")).toBeVisible()
  await expect(dialog.getByLabel("Unresolved links: 0")).toBeVisible()

  // Open the imported root, then A, then B through A's link.
  await dialog.getByRole("button", { name: "Open imported doc" }).click()
  await expect(dialog).toHaveCount(0)
  const tree = page.getByRole("tree", { name: "Documents" })
  await expect(tree.getByRole("treeitem", { name: vault, exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  )
  // The row's link is draggable, so it is exposed as a button named after the doc.
  await tree.getByRole("button", { name: "A", exact: true }).click()
  const editorA = page.locator(".ProseMirror").first()
  await expect(editorA).toContainText("See")
  await expect(editorA.locator("img")).toHaveCount(1)
  await editorA.locator("a[data-link-chip]").filter({ hasText: /^B$/ }).first().click()
  await expect(tree.getByRole("treeitem", { name: "B", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  )
  await expect(
    page.locator(".ProseMirror").first().getByRole("heading", { name: "Heading" }),
  ).toBeVisible()

  // Export the folder as an Obsidian vault from its row menu.
  await tree.getByRole("button", { name: "Actions for folder", exact: true }).click()
  await page.getByRole("menuitem", { name: "Export", exact: true }).click()
  const download = page.waitForEvent("download")
  await page.getByRole("menuitem", { name: "Obsidian vault (.zip)" }).click()
  const file = await (await download).path()
  const names = zipEntryNames(await readFile(file))
  expect(names.some((name) => name === "B.md" || name.endsWith("/B.md"))).toBe(true)
})
