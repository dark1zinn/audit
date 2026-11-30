import "../../../test/dom.ts"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { cleanup, fireEvent, waitFor } from "@testing-library/react"
import type { EmbedContent, EmbedTarget } from "@audit/domain/docs/schema"
import type { DocId, EntityId } from "@audit/domain/ids"
import type { JsonNode } from "@audit/editor/json"
import { apiRequests, serveApi } from "../../../test/api.ts"
import { renderWithProviders } from "../../../test/render.tsx"

// Loaded after dom.ts registers the Lingui macro mock; static imports evaluate too early.
const { RichText } = await import("../rich-text/rich-text.tsx")
const { EmbedScope } = await import("./embed.tsx")
const { invalidationsFor } = await import("../../lib/realtime.ts")

const A = "00000000-0000-4000-8000-00000000000a" as DocId
const B = "00000000-0000-4000-8000-00000000000b" as EntityId
const C = "00000000-0000-4000-8000-00000000000c" as EntityId
const D = "00000000-0000-4000-8000-00000000000d" as EntityId
const E = "00000000-0000-4000-8000-00000000000e" as EntityId
const SECRET = "00000000-0000-4000-8000-0000000000ff" as EntityId

const embed = (targetId: string, title: string, anchor: string | null = null): JsonNode => ({
  type: "embed",
  attrs: { targetType: "doc", targetId, anchor, title },
})
const paragraph = (text: string): JsonNode => ({
  type: "paragraph",
  content: [{ type: "text", text }],
})
// A type alias, not an interface, so it fits the API's `RichDoc` record.
type Doc = { readonly type: "doc"; readonly content: JsonNode[] }
const doc = (...content: JsonNode[]): Doc => ({ type: "doc", content })

/** The docs the stand-in server knows; anything else is answered as unavailable. */
let docs: Record<string, { title: string; content: Doc }> = {}

const answer = ({ targetId, anchor }: EmbedTarget): EmbedContent => {
  const found = docs[targetId]
  return found === undefined
    ? { _tag: "EmbedUnavailable", targetId, anchor }
    : {
        _tag: "DocEmbed",
        targetId,
        anchor,
        title: found.title,
        projectKey: null,
        heading: null,
        content: found.content,
      }
}

beforeEach(() => {
  docs = {}
  serveApi(({ method, url, body }) => {
    if (method !== "POST" || url.pathname !== "/api/entities/embeds") return undefined
    const { targets } = body as { targets: EmbedTarget[] }
    return Response.json(targets.map(answer))
  })
})

afterEach(cleanup)

const embedCalls = () => apiRequests.filter((r) => r.url.pathname === "/api/entities/embeds")

describe("embeds", () => {
  test("a doc embed renders the target's content with a link to it, in one request", async () => {
    docs[B] = { title: "Glossary", content: doc(paragraph("Terms we use")) }
    docs[C] = { title: "Setup", content: doc(paragraph("Install steps")) }
    const view = await renderWithProviders(
      <RichText doc={doc(embed(B, "Glossary"), embed(C, "Setup"))} />,
    )
    expect(await view.findByText("Terms we use")).toBeTruthy()
    expect(await view.findByText("Install steps")).toBeTruthy()
    const link = view.getByRole("link", { name: "Glossary" })
    expect(link.getAttribute("href")).toBe(`/docs/${B}`)
    expect(embedCalls()).toHaveLength(1)
  })

  test("a hidden target reads 'Restricted item' without the title stored in the doc", async () => {
    const view = await renderWithProviders(
      <RichText doc={doc(embed(SECRET, "Layoff list"), embed("not-an-id", "Bogus"))} />,
    )
    await waitFor(() => expect(view.getAllByText("Restricted item")).toHaveLength(2))
    expect(view.queryByText(/Layoff list|Bogus/)).toBeNull()
    // The malformed id never reaches the server.
    expect(JSON.stringify(embedCalls().map((r) => r.body))).not.toContain("not-an-id")
  })

  test("a doc embedding itself shows a notice instead of its content", async () => {
    docs[A] = { title: "Self", content: doc(paragraph("Self body")) }
    const view = await renderWithProviders(
      <EmbedScope docId={A}>
        <RichText doc={doc(paragraph("Self body"), embed(A, "Self"))} />
      </EmbedScope>,
    )
    expect(await view.findByText(/This embed contains itself/)).toBeTruthy()
    expect(view.getAllByText("Self body")).toHaveLength(1)
    expect(embedCalls()).toHaveLength(0)
  })

  test("a loop through another doc stops where the first doc comes back", async () => {
    docs[B] = { title: "Loop B", content: doc(paragraph("B body"), embed(A, "Loop A")) }
    const view = await renderWithProviders(
      <EmbedScope docId={A}>
        <RichText doc={doc(embed(B, "Loop B"))} />
      </EmbedScope>,
    )
    expect(await view.findByText("B body")).toBeTruthy()
    expect(await view.findByText(/This embed contains itself/)).toBeTruthy()
  })

  test("embeds nest three levels deep, then link instead", async () => {
    docs[B] = { title: "One", content: doc(paragraph("level one"), embed(C, "Two")) }
    docs[C] = { title: "Two", content: doc(paragraph("level two"), embed(D, "Three")) }
    docs[D] = { title: "Three", content: doc(paragraph("level three"), embed(E, "Four")) }
    docs[E] = { title: "Four", content: doc(paragraph("level four")) }
    const view = await renderWithProviders(
      <EmbedScope docId={A}>
        <RichText doc={doc(embed(B, "One"))} />
      </EmbedScope>,
    )
    expect(await view.findByText("level three")).toBeTruthy()
    expect(await view.findByText(/Embeds stop at three levels/)).toBeTruthy()
    expect(view.queryByText("level four")).toBeNull()
    // The deepest target is not checked yet, so its stored title stays out.
    expect(view.queryByText(/Four/)).toBeNull()
    expect(
      embedCalls().flatMap((r) =>
        (r.body as { targets: EmbedTarget[] }).targets.map((t) => t.targetId),
      ),
    ).not.toContain(E)
  })

  test("an edit to the target doc refreshes the embed", async () => {
    docs[B] = { title: "Live", content: doc(paragraph("first draft")) }
    const view = await renderWithProviders(<RichText doc={doc(embed(B, "Live", "h-1"))} />)
    expect(await view.findByText("first draft")).toBeTruthy()

    docs[B] = { title: "Live", content: doc(paragraph("second draft")) }
    const keys = invalidationsFor({
      _tag: "DocChanged",
      kind: "edited",
      docId: B as DocId,
      entityId: B,
      projectId: null,
      actorId: null,
      version: 2,
    })
    await Promise.all(keys.map((queryKey) => view.queryClient.invalidateQueries({ queryKey })))
    expect(await view.findByText("second draft")).toBeTruthy()
  })

  test("a stored image embeds as the image, another file as its download card", async () => {
    const image = "00000000-0000-4000-8000-0000000000a1" as EntityId
    const pdf = "00000000-0000-4000-8000-0000000000a2" as EntityId
    serveApi(({ url, body }) => {
      if (url.pathname !== "/api/entities/embeds") return undefined
      const { targets } = body as { targets: EmbedTarget[] }
      return Response.json(
        targets.map(({ targetId, anchor }) => ({
          _tag: "EntityEmbed",
          targetId,
          anchor,
          type: "file",
          title: targetId === image ? "photo.png" : "report.pdf",
          mime: targetId === image ? "image/png" : "application/pdf",
        })),
      )
    })
    const file = (targetId: string, title: string): JsonNode => ({
      type: "embed",
      attrs: { targetType: "file", targetId, anchor: null, title },
    })
    const view = await renderWithProviders(
      <RichText doc={doc(file(image, "photo.png"), file(pdf, "report.pdf"))} />,
    )
    const img = await view.findByRole("img", { name: "photo.png" })
    expect(img.getAttribute("src")).toBe(`/files/${image}`)
    const link = await view.findByRole("link", { name: "report.pdf" })
    expect(link.getAttribute("href")).toBe(`/files/${pdf}`)
  })

  test("the header of a section or block embed opens the target at that anchor", async () => {
    docs[B] = { title: "Runbook", content: doc(paragraph("Restart the queue")) }
    const view = await renderWithProviders(
      <RichText doc={doc(embed(B, "Runbook", "^b-restart"))} />,
    )
    const link = await view.findByRole("link", { name: "Runbook" })
    expect(link.getAttribute("href")).toBe(`/docs/${B}?anchor=b-restart`)
    fireEvent.click(link)
    await waitFor(() => expect(view.router.state.location.pathname).toBe(`/docs/${B}`))
    expect(view.router.state.location.search).toEqual({ anchor: "b-restart" })
  })
})
