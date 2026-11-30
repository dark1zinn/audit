import "../../../test/dom.ts"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { cleanup, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { Schema } from "effect"
import { DocNode } from "@audit/domain/docs/schema"
import type { UnlinkedMention } from "@audit/domain/graph/schema"
import type { DocId } from "@audit/domain/ids"
import { apiRequests, serveApi } from "../../../test/api.ts"
import { renderWithProviders } from "../../../test/render.tsx"

// Dynamic: the Lingui macro mock in test/dom.ts must be installed before the import graph loads.
const { UnlinkedMentions } = await import("./unlinked-mentions.tsx")

const docId = "00000000-0000-4000-8000-000000000001" as DocId
const editable = "00000000-0000-4000-8000-000000000002" as DocId
const readOnly = "00000000-0000-4000-8000-000000000003" as DocId

const mention = (sourceId: DocId, title: string, canLink: boolean): UnlinkedMention => ({
  sourceId,
  sourceTitle: title,
  projectKey: null,
  text: "pricing model",
  snippet: "We revised the pricing model last week.",
  count: 1,
  canLink,
})

/**
 * The link command's answer, encoded with the contract's schema: a field added to `DocNode` fails
 * the typecheck here instead of making the client reject the reply at run time.
 */
const linkedSource = (sourceId: DocId) =>
  Schema.encodeSync(DocNode)({
    id: sourceId,
    parentId: docId,
    projectId: null,
    title: "Sales notes",
    icon: null,
    position: "a0",
    restricted: false,
    reviewEveryDays: null,
    ownerUserId: null,
    verifiedAt: null,
    lastEditedAt: null,
    updatedAt: new Date(),
    createdBy: null,
    version: 2,
    dailyDate: null,
    personal: false,
    properties: {},
    aliases: [],
  })

let hits: UnlinkedMention[] = []

beforeEach(() => {
  hits = [mention(editable, "Sales notes", true), mention(readOnly, "Board minutes", false)]
  serveApi(({ method, url, body }) => {
    if (method === "GET" && url.pathname === `/api/docs/${docId}/unlinked-mentions`) {
      return Response.json(hits)
    }
    if (method === "POST" && url.pathname === `/api/docs/${docId}/unlinked-mentions/link`) {
      const { sourceId } = body as { sourceId: DocId }
      hits = hits.filter((hit) => hit.sourceId !== sourceId)
      return Response.json(linkedSource(sourceId))
    }
    return undefined
  })
})

afterEach(cleanup)

describe("UnlinkedMentions", () => {
  test("lists each source with the mention marked; Link only where the reader may edit", async () => {
    const view = await renderWithProviders(<UnlinkedMentions docId={docId} />)
    const section = await view.findByRole("region", { name: "Unlinked mentions" })
    const items = await within(section).findAllByRole("listitem")
    expect(items).toHaveLength(2)
    expect(items[0]?.querySelector("mark")?.textContent).toBe("pricing model")
    expect(within(items[0]!).getByRole("link", { name: "Sales notes" })).toBeTruthy()
    expect(within(items[0]!).queryByRole("button", { name: /Link the mention/ })).toBeTruthy()
    expect(within(items[1]!).queryByRole("button")).toBeNull()
  })

  test("Link sends the source to the link command and refreshes the list", async () => {
    const view = await renderWithProviders(<UnlinkedMentions docId={docId} />)
    const button = await view.findByRole("button", { name: "Link the mention in Sales notes" })
    await userEvent.click(button)
    await waitFor(() => expect(view.queryByText("Sales notes")).toBeNull())
    const post = apiRequests.find((request) => request.method === "POST")
    expect(post?.body).toEqual({ sourceId: editable })
    expect(view.getByText("Board minutes")).toBeTruthy()
  })
})
