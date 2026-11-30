import "../../../test/dom.ts"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { Schema } from "effect"
import { DocNode, DocSwitchHit } from "@audit/domain/docs/schema"
import type { DocId, EntityId } from "@audit/domain/ids"
import { apiRequests, serveApi } from "../../../test/api.ts"
import { renderWithProviders } from "../../../test/render.tsx"
// Loaded after dom.ts registers the Lingui macro mock; static imports evaluate too early.
const { QuickSwitcher, setQuickSwitcherOpen } = await import("./quick-switcher.tsx")
const { closeTab, openTab, parseTabs } = await import("./doc-tabs.ts")

const encodeHits = Schema.encodeSync(Schema.Array(DocSwitchHit))
const encodeNode = Schema.encodeSync(DocNode)

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}` as DocId
const CURRENT = id(1)
const ROADMAP = id(2)
const PLANNING = id(3)
const CREATED = id(4)

const hits: ReadonlyArray<DocSwitchHit> = [
  {
    docId: ROADMAP,
    title: "Quarterly roadmap",
    icon: null,
    projectId: null,
    projectKey: null,
    match: "title",
    text: "Quarterly roadmap",
    updatedAt: new Date(0),
  },
  {
    docId: PLANNING,
    title: "Planning",
    icon: null,
    projectId: null,
    projectKey: null,
    match: "heading",
    text: "Quarterly forecast",
    updatedAt: new Date(0),
  },
]

const serveSwitcher = () =>
  serveApi(({ url, method, body }) => {
    if (url.pathname === "/api/search/docs") {
      const q = (url.searchParams.get("q") ?? "").toLowerCase()
      return Response.json(encodeHits(q.startsWith("quar") ? hits : []))
    }
    if (url.pathname === "/api/docs" && method === "POST") {
      const title = (body as { title: string }).title
      return Response.json(
        encodeNode({
          id: CREATED,
          parentId: "018f0000-0000-7000-8000-000000000001" as EntityId,
          projectId: null,
          title,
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
          aliases: [],
        }),
      )
    }
    return undefined
  })

/** The persisted tab order, as the docs page would restore it. */
const tabIds = () => parseTabs(localStorage.getItem("audit.docTabs")).tabs.map((tab) => tab.id)

const page = () => within(document.body)

const openSwitcher = () =>
  act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyO", ctrlKey: true }))
  })

const typeQuery = async (text: string) => {
  const input = await page().findByRole("combobox", { name: "Find a document" })
  await userEvent.type(input, text)
  return input
}

const render = () => renderWithProviders(<QuickSwitcher />, { route: `/docs/${CURRENT}` })

beforeEach(() => {
  for (const doc of [CURRENT, ROADMAP, PLANNING, CREATED]) closeTab(doc)
  serveSwitcher()
  openTab({ id: CURRENT, projectKey: null })
})

afterEach(() => {
  cleanup()
  setQuickSwitcherOpen(false)
})

describe("quick switcher", () => {
  test("Ctrl+O opens it; Enter opens the match in the current tab", async () => {
    const { router } = await render()
    await openSwitcher()
    const input = await typeQuery("quar")
    await page().findByText("Quarterly roadmap")
    fireEvent.keyDown(input, { key: "Enter" })
    await waitFor(() => expect(router.state.location.pathname).toBe(`/docs/${ROADMAP}`))
    // The tab is swapped when the docs page opens the doc the route now shows.
    expect(tabIds()).toEqual([CURRENT])
    openTab({ id: ROADMAP, projectKey: null })
    expect(tabIds()).toEqual([ROADMAP])
    expect(page().queryByRole("dialog")).toBeNull()
  })

  test("Ctrl+Enter opens the match in a new tab", async () => {
    const { router } = await render()
    await openSwitcher()
    const input = await typeQuery("quar")
    await page().findByText("Quarterly roadmap")
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true })
    await waitFor(() => expect(router.state.location.pathname).toBe(`/docs/${ROADMAP}`))
    expect(tabIds()).toEqual([CURRENT, ROADMAP])
  })

  test("a heading match scrolls to the heading", async () => {
    const { router } = await render()
    await openSwitcher()
    const input = await typeQuery("quar")
    await page().findByText("Heading: Quarterly forecast")
    fireEvent.keyDown(input, { key: "ArrowDown" })
    fireEvent.keyDown(input, { key: "Enter" })
    await waitFor(() => expect(router.state.location.pathname).toBe(`/docs/${PLANNING}`))
    expect(router.state.location.search).toEqual({ heading: "Quarterly forecast" })
  })

  test("a query with no match offers to create the doc", async () => {
    const { router } = await render()
    await openSwitcher()
    const input = await typeQuery("Brand new page")
    await page().findByText("Create doc “Brand new page”")
    fireEvent.keyDown(input, { key: "Enter" })
    await waitFor(() => expect(router.state.location.pathname).toBe(`/docs/${CREATED}`))
    const create = apiRequests.find((request) => request.url.pathname === "/api/docs")
    expect(create?.body).toEqual({
      parentId: "018f0000-0000-7000-8000-000000000001",
      title: "Brand new page",
    })
  })
})
