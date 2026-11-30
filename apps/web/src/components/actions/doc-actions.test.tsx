import "../../../test/dom.ts"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { useQuery } from "@tanstack/react-query"
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react"
import type { DocId, EntityId, UserId } from "@audit/domain/ids"
import type { DocDetail, DocNode } from "@audit/domain/docs/schema"
import type { Me } from "@audit/domain/identity/schema"
import { apiRequests, serveApi } from "../../../test/api.ts"
import { renderWithProviders } from "../../../test/render.tsx"
import type { EntityTarget } from "./types.ts"
// Loaded after dom.ts registers the Lingui macro mock; static imports evaluate too early.
const { sessionQuery } = await import("../../lib/queries.ts")
const { docQuery, docTreeQuery } = await import("../docs/queries.ts")
const { useDocActions } = await import("./doc-actions.ts")

type DocTarget = Extract<EntityTarget, { kind: "doc" }>

const ME = "user-me" as UserId
const OTHER = "user-other" as UserId

const makeDoc = (overrides: Partial<DocNode> = {}): DocNode => ({
  id: "doc-1" as DocId,
  parentId: "space-1" as EntityId,
  projectId: null,
  title: "Spec",
  icon: null,
  position: "a",
  restricted: false,
  reviewEveryDays: null,
  ownerUserId: null,
  verifiedAt: null,
  lastEditedAt: null,
  updatedAt: new Date(0),
  createdBy: OTHER,
  version: 1,
  dailyDate: null,
  personal: false,
  properties: {},
  aliases: [],
  ...overrides,
})

const makeMe = (): Me => ({
  userId: ME,
  email: "me@example.com",
  displayName: "Me",
  title: null,
  role: "member",
  timezone: "UTC",
  locale: null,
  twoFactorEnabled: false,
  twoFactorRequired: false,
  workspace: {
    name: "Audit",
    defaultLocale: "en",
    defaultTheme: "system",
    accentColor: "#000000",
    membersCanInvite: false,
    editorSourceMode: false,
  },
  editor: { sourceMode: false, vimKeys: false },
})

const Probe = ({ target }: { readonly target: DocTarget }) => {
  const groups = useDocActions(target, true)
  const del = groups.flat().find((action) => action.id === "delete")
  return (
    <div>
      <span data-testid="state">{del?.disabled ? "disabled" : "enabled"}</span>
      <span data-testid="reason">{del?.disabledReason ?? ""}</span>
      <span data-testid="confirm">{del?.confirm?.title ?? ""}</span>
    </div>
  )
}

const renderFor = async (
  doc: DocNode,
  myRole: DocDetail["myRole"],
  children: ReadonlyArray<DocNode>,
) => {
  const target: DocTarget = { kind: "doc", doc }
  return renderWithProviders(<Probe target={target} />, {
    seed: (queryClient) => {
      queryClient.setQueryData(sessionQuery.queryKey, makeMe())
      queryClient.setQueryData(docQuery(doc.id).queryKey, { ...doc, myRole })
      queryClient.setQueryData(docTreeQuery(null).queryKey, [doc, ...children])
    },
  })
}

const text = (testId: string) => within(document.body).getByTestId(testId).textContent ?? ""

beforeEach(() => serveApi(() => undefined))
afterEach(() => {
  cleanup()
  window.history.replaceState(null, "", "/")
})

describe("doc delete rules", () => {
  test("creator editor can delete", async () => {
    await renderFor(makeDoc({ createdBy: ME }), "editor", [])
    expect(text("state")).toBe("enabled")
  })

  test("manager can delete someone else's doc", async () => {
    await renderFor(makeDoc(), "manager", [])
    expect(text("state")).toBe("enabled")
  })

  test("non-creator editor is disabled with the reason", async () => {
    await renderFor(makeDoc(), "editor", [])
    expect(text("state")).toBe("disabled")
    expect(text("reason")).toBe("Only the creator or a manager can delete this doc")
  })

  test("confirm text omits the count when there are no sub-docs", async () => {
    await renderFor(makeDoc({ createdBy: ME }), "manager", [])
    expect(text("confirm")).toBe("Delete “Spec”?")
  })

  test("confirm text uses the singular for one sub-doc", async () => {
    const doc = makeDoc({ createdBy: ME })
    const child = makeDoc({ id: "doc-2" as DocId, parentId: doc.id, title: "Child" })
    await renderFor(doc, "manager", [child])
    expect(text("confirm")).toBe("Delete “Spec” and its 1 sub-doc?")
  })

  test("confirm text counts several sub-docs", async () => {
    const doc = makeDoc({ createdBy: ME })
    const children = ["doc-2", "doc-3", "doc-4"].map((id) =>
      makeDoc({ id: id as DocId, parentId: doc.id, title: `Child ${id}` }),
    )
    await renderFor(doc, "manager", children)
    expect(text("confirm")).toBe("Delete “Spec” and its 3 sub-docs?")
  })
})

describe("deleting the open doc", () => {
  /** The doc's delete action as a button. */
  const Pane = ({ target }: { readonly target: DocTarget }) => {
    const del = useDocActions(target, true)
      .flat()
      .find((action) => action.id === "delete")
    return (
      <button type="button" onClick={() => del?.run?.()}>
        Delete
      </button>
    )
  }
  /** Like the doc page: the doc's error (its 404 once deleted) replaces the pane holding the menu. */
  const DocPage = ({ target }: { readonly target: DocTarget }) => {
    const detail = useQuery(docQuery(target.doc.id))
    return detail.isError ? <p>Gone</p> : <Pane target={target} />
  }

  test("leaves the doc even when its pane unmounts before the delete answers", async () => {
    // A well-formed id: the client encodes the delete request's path params.
    const doc = makeDoc({ id: "01a227e4-937b-75e0-9654-679cafea78d5" as DocId, createdBy: ME })
    window.history.replaceState(null, "", `/docs/${doc.id}`)
    const reply = Promise.withResolvers<Response>()
    const deletePath = `/api/docs/${doc.id}/delete`
    serveApi(({ url }) => (url.pathname === deletePath ? reply.promise : undefined))
    const { router, queryClient } = await renderWithProviders(
      <DocPage target={{ kind: "doc", doc }} />,
      {
        route: `/docs/${doc.id}`,
        seed: (client) => {
          client.setQueryData(sessionQuery.queryKey, makeMe())
          // Fresh until invalidated, so mounting does not refetch it.
          client.setQueryDefaults(docQuery(doc.id).queryKey, { staleTime: Infinity })
          client.setQueryData(docQuery(doc.id).queryKey, { ...doc, myRole: "editor" })
          client.setQueryData(docTreeQuery(null).queryKey, [doc])
        },
      },
    )

    fireEvent.click(within(document.body).getByRole("button", { name: "Delete" }))
    await waitFor(() =>
      expect(apiRequests.some((request) => request.url.pathname === deletePath)).toBe(true),
    )
    // The realtime event lands while the delete is in flight: the doc refetches, 404s, and its
    // error replaces the pane, unmounting the menu that started the delete.
    await act(() => queryClient.invalidateQueries({ queryKey: docQuery(doc.id).queryKey }))
    await within(document.body).findByText("Gone")
    reply.resolve(new Response(null, { status: 200 }))

    await waitFor(() => expect(router.state.location.pathname).toBe("/docs"))
  })
})
