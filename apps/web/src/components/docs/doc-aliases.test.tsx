import "../../../test/dom.ts"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { cleanup, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { DocDetail } from "@audit/domain/docs/schema"
import type { DocId, EntityId } from "@audit/domain/ids"
import { apiRequests, serveApi } from "../../../test/api.ts"
import { renderWithProviders } from "../../../test/render.tsx"
// Loaded after dom.ts registers the Lingui macro mock; static imports evaluate too early.
const { AliasesField, parseAliases } = await import("./doc-aliases.tsx")

const doc: DocDetail = {
  id: "00000000-0000-4000-8000-000000000001" as DocId,
  parentId: "00000000-0000-4000-8000-000000000002" as EntityId,
  projectId: null,
  title: "Quarterly planning",
  icon: null,
  position: "a",
  restricted: false,
  reviewEveryDays: null,
  ownerUserId: null,
  verifiedAt: null,
  lastEditedAt: null,
  updatedAt: new Date(0),
  createdBy: null,
  version: 1,
  dailyDate: null,
  personal: false,
  properties: {},
  aliases: ["Planning"],
  myRole: "editor",
}

beforeEach(() =>
  serveApi(({ url, body }) =>
    url.pathname === `/api/docs/${doc.id}/aliases`
      ? Response.json({ ...doc, updatedAt: doc.updatedAt.toISOString(), ...(body as object) })
      : undefined,
  ),
)
afterEach(cleanup)

describe("AliasesField", () => {
  test("parses a comma-separated list, dropping blanks", () => {
    expect(parseAliases(" Q3 plan, , Planning ,")).toEqual(["Q3 plan", "Planning"])
  })

  test("an editor saves the aliases as a list", async () => {
    const view = await renderWithProviders(<AliasesField doc={doc} canWrite />)
    const input = view.getByRole("textbox", { name: "Aliases" })
    expect((input as HTMLInputElement).value).toBe("Planning")
    // Typed with userEvent: a bare fireEvent change/input set the DOM value but never reached the
    // field's onChange when this file ran on its own (it did after other test files).
    await userEvent.clear(input)
    await userEvent.type(input, "Planning, Q3 plan ,")
    await userEvent.click(view.getByRole("button", { name: "Save" }))
    await waitFor(() =>
      expect(
        apiRequests.find((request) => request.url.pathname.endsWith("/aliases"))?.body,
      ).toEqual({ aliases: ["Planning", "Q3 plan"] }),
    )
  })

  test("a reader sees the aliases without a field", async () => {
    const view = await renderWithProviders(<AliasesField doc={doc} canWrite={false} />)
    expect(view.getByText("Planning")).toBeTruthy()
    expect(view.queryByRole("textbox")).toBeNull()
  })
})
