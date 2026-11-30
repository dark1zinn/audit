import "../../../test/dom.ts"
import { afterEach, expect, test } from "bun:test"
import { cleanup, fireEvent, waitFor } from "@testing-library/react"
import type { DocNode } from "@audit/domain/docs/schema"
import type { DocId, EntityId, ProjectId } from "@audit/domain/ids"
import { renderWithProviders } from "../../../test/render.tsx"
// Loaded after dom.ts registers the Lingui macro mock; static imports evaluate too early.
const { DocTree } = await import("./doc-tree.tsx")

const doc = (id: string, position: string): DocNode => ({
  id: id as DocId,
  parentId: "project-1" as EntityId,
  projectId: "project-1" as ProjectId,
  title: id,
  icon: null,
  position,
  restricted: false,
  reviewEveryDays: null,
  ownerUserId: null,
  verifiedAt: null,
  lastEditedAt: null,
  updatedAt: new Date(0),
  version: 1,
  createdBy: null,
  dailyDate: null,
  personal: false,
  properties: {},
  aliases: [],
})

afterEach(cleanup)

test("clicking a row opens its doc through the router, not a page reload", async () => {
  const view = await renderWithProviders(
    <DocTree
      docs={[doc("A", "a0"), doc("B", "a1")]}
      activeDocId={"A" as DocId}
      hrefFor={(docId) => `/docs/${docId}`}
    />,
    { route: "/docs/A" },
  )
  const row = view.getByRole("button", { name: "B" })
  // A real click: the press, the release, then the click, with no movement in between.
  fireEvent.pointerDown(row, { button: 0, isPrimary: true, pointerType: "mouse" })
  fireEvent.pointerUp(row, { button: 0, isPrimary: true, pointerType: "mouse" })
  // The router handles the click and cancels the browser's own navigation (a full reload).
  const handled = !fireEvent.click(row, { button: 0 })
  expect(handled).toBe(true)
  await waitFor(() => expect(view.router.state.location.pathname).toBe("/docs/B"))
})
