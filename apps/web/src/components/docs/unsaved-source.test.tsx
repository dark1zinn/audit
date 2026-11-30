import "../../../test/dom.ts"
import { afterEach, describe, expect, test } from "bun:test"
import { cleanup, fireEvent, waitFor } from "@testing-library/react"
import type { DocId } from "@audit/domain/ids"
import { fromSource, toSource } from "@audit/editor/source"
import { jsonToYdoc, ydocToJson } from "@audit/editor/ydoc"
import { apiRequests, serveApi } from "../../../test/api.ts"
import { renderWithProviders } from "../../../test/render.tsx"
// Loaded after dom.ts registers the Lingui macro mock; static imports evaluate too early.
const { UnsavedSourceNotice } = await import("./unsaved-source.tsx")
const { parseUnsaved, setUnsavedSource, unsavedSourceOf } = await import("./doc-tabs.ts")

const DOC = "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b" as DocId
const VERSION = {
  id: "0b2e9a4c-1d3f-4a5b-8c6d-7e8f9a0b1c2d",
  docId: DOC,
  version: 2,
  label: "Before source mode",
  kind: "named",
  createdBy: null,
  createdAt: "2026-11-29T12:00:00.000Z",
}

afterEach(() => {
  cleanup()
  setUnsavedSource(DOC, null)
})

describe("kept source-mode edits", () => {
  test("are stored per doc and survive a reload of the store", () => {
    setUnsavedSource(DOC, { base: "Alpha ^p1\n", text: "Alpha mine ^p1\n" })
    expect(parseUnsaved(localStorage.getItem("audit.unsavedSource"))).toEqual({
      [DOC]: { base: "Alpha ^p1\n", text: "Alpha mine ^p1\n" },
    })
    expect(parseUnsaved("not json")).toEqual({})
    expect(parseUnsaved(JSON.stringify({ [DOC]: { text: 1 } }))).toEqual({})
  })

  test("Retry writes them after the version, merged with what changed since; a failure keeps them", async () => {
    const ydoc = jsonToYdoc(fromSource("Hey Alpha ^p1\n").toJSON())
    setUnsavedSource(DOC, { base: "Alpha ^p1\n", text: "Alpha mine ^p1\n" })
    let versionWorks = false
    serveApi(({ url, method }) =>
      url.pathname === `/api/docs/${DOC}/versions` && method === "POST"
        ? versionWorks
          ? Response.json(VERSION)
          : Response.json({ _tag: "Conflict", message: "busy" }, { status: 409 })
        : undefined,
    )
    const view = await renderWithProviders(<UnsavedSourceNotice docId={DOC} ydoc={ydoc} />)
    expect(await view.findByText(/not saved yet/)).toBeDefined()

    fireEvent.click(view.getByRole("button", { name: "Retry" }))
    expect(await view.findByText(/still not saved/)).toBeDefined()
    expect(toSource(ydocToJson(ydoc))).toBe("Hey Alpha ^p1\n")
    expect(unsavedSourceOf(DOC)).not.toBeNull()

    versionWorks = true
    fireEvent.click(view.getByRole("button", { name: "Retry" }))
    await waitFor(() => expect(unsavedSourceOf(DOC)).toBeNull())
    expect(toSource(ydocToJson(ydoc))).toBe("Hey Alpha mine ^p1\n")
    expect(apiRequests.some((request) => request.url.pathname.endsWith("/versions"))).toBe(true)
    expect(view.queryByRole("alert")).toBeNull()
  })

  test("Discard asks twice before dropping them", async () => {
    const ydoc = jsonToYdoc(fromSource("Alpha ^p1\n").toJSON())
    setUnsavedSource(DOC, { base: "Alpha ^p1\n", text: "Alpha mine ^p1\n" })
    const view = await renderWithProviders(<UnsavedSourceNotice docId={DOC} ydoc={ydoc} />)
    fireEvent.click(await view.findByRole("button", { name: "Discard" }))
    expect(unsavedSourceOf(DOC)).not.toBeNull()
    fireEvent.click(view.getByRole("button", { name: "Discard my changes for good" }))
    expect(unsavedSourceOf(DOC)).toBeNull()
    expect(toSource(ydocToJson(ydoc))).toBe("Alpha ^p1\n")
  })
})
