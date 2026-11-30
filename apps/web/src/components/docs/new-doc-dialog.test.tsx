import "../../../test/dom.ts"
import { afterEach, describe, expect, test } from "bun:test"
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react"
import type { ImportIssue } from "@audit/domain/docs/schema"
import type { DocId, EntityId } from "@audit/domain/ids"
import { serveApi } from "../../../test/api.ts"
import { renderWithProviders } from "../../../test/render.tsx"
// Loaded after dom.ts registers the Lingui macro mock; static imports evaluate too early.
const { NewDocDialog } = await import("./new-doc-dialog.tsx")

const PARENT = "00000000-0000-4000-8000-0000000000a1" as EntityId
const DOC = "00000000-0000-4000-8000-0000000000d1" as DocId

/** Answers the Markdown import with a doc carrying `issues`. */
const serveImport = (issues: ReadonlyArray<ImportIssue>) =>
  serveApi(({ method, url }) =>
    method === "POST" && url.pathname === "/api/docs/import"
      ? Response.json({
          id: DOC,
          parentId: PARENT,
          projectId: null,
          title: "Notes",
          icon: null,
          position: "a",
          restricted: false,
          reviewEveryDays: null,
          ownerUserId: null,
          verifiedAt: null,
          lastEditedAt: null,
          updatedAt: new Date(0).toISOString(),
          createdBy: null,
          version: 1,
          dailyDate: null,
          personal: false,
          properties: {},
          aliases: [],
          issues,
        })
      : undefined,
  )

/** Opens the dialog and imports `Notes.md`. */
const importMarkdown = async () => {
  const view = await renderWithProviders(
    <NewDocDialog parentId={PARENT} hrefFor={(docId) => `/docs/${docId}`} />,
  )
  fireEvent.click(view.getByRole("button", { name: "New document" }))
  const dialog = within(document.body).getByRole("dialog")
  const input = dialog.querySelector<HTMLInputElement>("#import-markdown")
  if (input === null) throw new Error("no Markdown file input")
  const file = new File(["---\ntags: [bad tag!]\n---\n# Notes\n"], "Notes.md", {
    type: "text/markdown",
  })
  fireEvent.change(input, { target: { files: [file] } })
  return { ...view, dialog }
}

afterEach(cleanup)

describe("NewDocDialog Markdown import", () => {
  test("lists front matter it could not keep before opening the doc", async () => {
    serveImport([{ code: "invalid_tag", path: "", subject: "bad tag!" }])
    const { dialog, router } = await importMarkdown()

    await waitFor(() =>
      expect(
        within(dialog).getByText("Tag “bad tag!” is not a valid tag and was left out."),
      ).toBeTruthy(),
    )
    expect(router.state.location.pathname).toBe("/")

    fireEvent.click(within(dialog).getByRole("button", { name: "Open doc" }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/docs/${DOC}`))
  })

  test("opens the doc straight away when everything was kept", async () => {
    serveImport([])
    const { router } = await importMarkdown()

    await waitFor(() => expect(router.state.location.pathname).toBe(`/docs/${DOC}`))
  })
})
