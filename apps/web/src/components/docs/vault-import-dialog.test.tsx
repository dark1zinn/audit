import "../../../test/dom.ts"
import { afterEach, describe, expect, test } from "bun:test"
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react"
import type { VaultImport } from "@audit/domain/docs/vault"
import type { DocId, EntityId } from "@audit/domain/ids"
import { apiRequests, serveApi } from "../../../test/api.ts"
import { renderWithProviders } from "../../../test/render.tsx"
// Loaded after dom.ts registers the Lingui macro mock; static imports evaluate too early.
const { VaultImportDialog } = await import("./vault-import-dialog.tsx")

const PARENT = "00000000-0000-4000-8000-0000000000a1" as EntityId
const ROOT = "00000000-0000-4000-8000-0000000000b1" as DocId
const IMPORT_ID = "00000000-0000-4000-8000-0000000000c1"

/** A `VaultImport` as the server encodes it (dates as strings). */
const job = (overrides: Partial<Record<keyof VaultImport, unknown>>): Record<string, unknown> => ({
  id: IMPORT_ID,
  parentId: PARENT,
  name: "Garden",
  status: "queued",
  phase: "queued",
  done: 0,
  total: 0,
  rootDocId: null,
  report: null,
  failure: null,
  createdAt: new Date(0).toISOString(),
  finishedAt: null,
  ...overrides,
})

/** Answers the upload with a queued import, then each poll with the next of `polls` (the last repeats). */
const serveImport = (polls: ReadonlyArray<Record<string, unknown>>) => {
  let poll = 0
  serveApi(({ method, url }) => {
    if (method === "POST" && url.pathname === "/api/vault/import")
      return Response.json(job({}), { status: 202 })
    if (method === "GET" && url.pathname === `/api/vault/imports/${IMPORT_ID}`) {
      const next = polls[Math.min(poll, polls.length - 1)]
      poll += 1
      return Response.json(next)
    }
    return undefined
  })
}

const renderDialog = () =>
  renderWithProviders(
    <VaultImportDialog
      parentId={PARENT}
      onOpenChange={() => undefined}
      hrefFor={(docId) => `/docs/${docId}`}
      pollInterval={10}
    />,
    { seed: (queryClient) => queryClient.setQueryData(["docs", "space"], []) },
  )

/** Picks `vault.zip` and starts the import. */
const startImport = () => {
  const dialog = within(document.body).getByRole("dialog")
  const input = document.body.querySelector<HTMLInputElement>('input[type="file"]')
  if (input === null) throw new Error("no file input")
  const file = new File([new Uint8Array([0x50, 0x4b, 0x05, 0x06])], "vault.zip", {
    type: "application/zip",
  })
  fireEvent.change(input, { target: { files: [file] } })
  fireEvent.click(within(dialog).getByRole("button", { name: "Import" }))
  return dialog
}

afterEach(cleanup)

describe("VaultImportDialog", () => {
  test("uploads the zip, shows progress, then the report with its issues and the imported root", async () => {
    serveImport([
      job({ status: "running", phase: "notes", done: 1, total: 3 }),
      job({
        status: "done",
        phase: "done",
        done: 3,
        total: 3,
        rootDocId: ROOT,
        finishedAt: new Date(1000).toISOString(),
        report: {
          notes: 3,
          folders: 1,
          attachments: 1,
          resolvedLinks: 4,
          unresolvedLinks: 2,
          issues: [
            { code: "unresolved_link", path: "A.md", subject: "Missing note" },
            { code: "skipped_entry", path: ".obsidian/app.json", subject: ".obsidian/app.json" },
          ],
          moreIssues: 7,
        },
      }),
    ])
    const { router, queryClient } = await renderDialog()
    const dialog = startImport()

    await waitFor(() => expect(within(dialog).getByText("Writing notes: 1 of 3")).toBeTruthy())
    const upload = apiRequests.find((request) => request.url.pathname === "/api/vault/import")
    if (upload === undefined) throw new Error("the zip was not uploaded")
    expect(upload.url.searchParams.get("parentId")).toBe(PARENT)
    expect((upload.body as FormData).get("file")).toBeInstanceOf(File)

    await waitFor(() => expect(within(dialog).getByText("Imported “Garden”.")).toBeTruthy())
    expect(within(dialog).getByLabelText("Notes: 3")).toBeTruthy()
    expect(within(dialog).getByLabelText("Unresolved links: 2")).toBeTruthy()
    const issues = within(dialog).getByRole("list", { name: "Import issues" })
    expect(
      within(issues).getByText("Link “Missing note” matches no note, heading, block or file."),
    ).toBeTruthy()
    expect(within(issues).getByText("A.md")).toBeTruthy()
    expect(
      within(issues).getByText("“.obsidian/app.json” is a hidden or system entry and was skipped."),
    ).toBeTruthy()
    expect(within(dialog).getByText(/more issues/)).toBeTruthy()
    // The tree picks up the imported docs.
    expect(queryClient.getQueryState(["docs", "space"])?.isInvalidated).toBe(true)

    fireEvent.click(within(dialog).getByRole("button", { name: "Open imported doc" }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/docs/${ROOT}`))
  })

  test("a failed import shows why, and nothing to open", async () => {
    serveImport([
      job({
        status: "failed",
        phase: "reading",
        failure: "too_many_notes",
        finishedAt: new Date(1000).toISOString(),
      }),
    ])
    await renderDialog()
    const dialog = startImport()

    await waitFor(() =>
      expect(within(dialog).getByText("The vault has more than 5000 notes.")).toBeTruthy(),
    )
    expect(within(dialog).getByText("Import of “Garden” failed.")).toBeTruthy()
    expect(within(dialog).queryByRole("button", { name: "Open imported doc" })).toBeNull()
  })

  test("a rejected upload says the file is no vault zip", async () => {
    serveApi(({ url }) =>
      url.pathname === "/api/vault/import"
        ? Response.json({ _tag: "ValidationError", message: "not a zip" }, { status: 400 })
        : undefined,
    )
    await renderDialog()
    const dialog = startImport()

    await waitFor(() =>
      expect(
        within(dialog).getByText("The file is not a vault .zip, or it is too large."),
      ).toBeTruthy(),
    )
  })
})
