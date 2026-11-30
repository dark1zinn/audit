import "../../../test/dom.ts"
import { afterEach, describe, expect, test } from "bun:test"
import { Editor } from "@tiptap/core"
import { cleanup, waitFor } from "@testing-library/react"
import type { EntityId } from "@audit/domain/ids"
import { serveApi } from "../../../test/api.ts"
import { renderWithProviders } from "../../../test/render.tsx"

// Dynamic: the Lingui macro mock in test/dom.ts must be installed before the import graph loads.
const { LinksPane } = await import("./links-pane.tsx")
const { baseExtensions } = await import("./editor-extensions.ts")
const { docKeys } = await import("./queries.ts")

const docId = "00000000-0000-4000-8000-000000000001" as EntityId
const target = "00000000-0000-4000-8000-000000000002" as EntityId

afterEach(cleanup)

describe("LinksPane", () => {
  test("outgoing links list wikilinks once per target, and unresolved links by title", async () => {
    const wikilink = (targetId: string | null, title: string, anchor: string | null = null) => ({
      type: "wikilink",
      attrs: { targetType: "doc", targetId, title, anchor, alias: null },
    })
    const editor = new Editor({
      element: document.createElement("div"),
      extensions: baseExtensions,
      content: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              wikilink(target, "Roadmap"),
              wikilink(target, "Roadmap", "goals"),
              wikilink(null, "Not yet written"),
            ],
          },
        ],
      },
    })
    const view = await renderWithProviders(<LinksPane docId={docId} editor={editor} />, {
      seed: (queryClient) => {
        queryClient.setQueryData(docKeys.entity(target), {
          id: target,
          type: "doc",
          title: "Roadmap (renamed)",
          restricted: false,
          deleted: false,
        })
        queryClient.setQueryData(docKeys.backlinks(docId), [])
      },
    })
    const outgoing = await view.findByRole("region", { name: "Outgoing links" })
    expect(await view.findByRole("link", { name: "Roadmap (renamed)" })).toBeTruthy()
    expect(outgoing.querySelectorAll("li")).toHaveLength(2)
    expect(outgoing.textContent).toContain("Not yet written")
    expect(outgoing.textContent).toContain("not created yet")
    editor.destroy()
  })

  test("a source that links and embeds the doc is listed once, with both kinds", async () => {
    const source = "00000000-0000-4000-8000-000000000003" as EntityId
    const task = "00000000-0000-4000-8000-000000000004" as EntityId
    const backlink = (sourceId: EntityId, sourceType: string, title: string, kinds: string[]) => ({
      sourceId,
      sourceType,
      sourceTitle: title,
      kinds,
      snippet: "",
      updatedAt: new Date(0).toISOString(),
    })
    serveApi(({ url }) =>
      url.pathname === `/api/entities/${docId}/backlinks`
        ? Response.json([
            { type: "doc", items: [backlink(source, "doc", "Handbook", ["wikilink", "embed"])] },
            { type: "task", items: [backlink(task, "task", "Fix it", ["mention"])] },
          ])
        : undefined,
    )
    const view = await renderWithProviders(<LinksPane docId={docId} editor={null} />)
    const linked = await view.findByRole("region", { name: "Linked mentions" })
    await waitFor(() => expect(linked.textContent).toContain("Handbook"))
    const items = [...linked.querySelectorAll("li")]
    expect(items[0]?.textContent).toContain("links, embeds")
    expect(items[1]?.textContent).toContain("mentions")
    expect(linked.querySelector("h3")?.textContent).toBe("Linked mentions(2)")
  })
})
