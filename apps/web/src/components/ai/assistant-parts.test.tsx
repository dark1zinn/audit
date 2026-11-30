import "../../../test/dom.ts"
import { afterEach, beforeEach, expect, test } from "bun:test"
import { cleanup, waitFor } from "@testing-library/react"
import type { EntityRef } from "@audit/domain/docs/schema"
import type { DocId, EntityId } from "@audit/domain/ids"
import { markdownToJson } from "@audit/editor/markdown"
import { serveApi } from "../../../test/api.ts"
import { renderWithProviders } from "../../../test/render.tsx"
import { docKeys } from "../docs/queries.ts"

// Dynamic: the Lingui macro mock in test/dom.ts must be installed before the import graph loads.
const { PartView } = await import("./assistant-parts.tsx")
const { RichText } = await import("../rich-text/rich-text.tsx")

const docId = "00000000-0000-4000-8000-0000000000d1" as DocId

/** A stored assistant reply: a cited section (lossless, as the server stores it), math, a callout, a diagram and an embed. */
const REPLY = [
  `The target is in [[Roadmap#Goals]]<!--audit:doc:${docId}#goals1-->: $x^2$ per quarter.`,
  "",
  "> [!warning] Check first",
  "> Numbers are estimates.",
  "",
  "```mermaid",
  "graph TD; A-->B",
  "```",
  "",
  "![[Runbook]]",
].join("\n")

const seed = (queryClient: {
  setQueryData: (key: ReadonlyArray<unknown>, value: unknown) => unknown
}) => {
  const ref: EntityRef = {
    id: docId as unknown as EntityId,
    type: "doc",
    title: "Roadmap",
    restricted: false,
    deleted: false,
  }
  queryClient.setQueryData(docKeys.entity(docId as unknown as EntityId), ref)
  queryClient.setQueryData(docKeys.anchors(docId), [
    { anchorId: "goals1", kind: "heading", text: "Goals", position: 0 },
  ])
}

beforeEach(() => serveApi(() => undefined))
afterEach(cleanup)

test("an assistant reply renders math, callouts and live wikilinks like a doc, without diagrams or embeds", async () => {
  const reply = await renderWithProviders(
    <PartView part={{ _tag: "text", text: REPLY }} markdown />,
    { seed },
  )
  const docView = await renderWithProviders(<RichText doc={markdownToJson(REPLY)} />, { seed })
  const replyRoot = reply.container.querySelector(".rich-text-compact")
  const docRoot = docView.container.querySelector(".rich-text:not(.rich-text-compact)")
  if (replyRoot === null || docRoot === null) throw new Error("both should render rich text")

  for (const root of [replyRoot, docRoot]) {
    // The cited section is a live link to that heading of the doc, named by its live title.
    await waitFor(() => {
      const chip = root.querySelector("a[data-link-chip]")
      expect(chip?.textContent).toBe("Roadmap › Goals")
      expect(chip?.getAttribute("href")).toContain(`${docId}?anchor=goals1`)
    })
    await waitFor(() => expect(root.querySelector(".katex")).not.toBeNull())
    const callout = root.querySelector('aside[data-callout][data-type="warning"]')
    expect(callout?.getAttribute("data-title")).toBe("Check first")
    for (const raw of ["[[", "$x", "[!", "<!--"]) expect(root.textContent).not.toContain(raw)
  }

  // The chat subset: the diagram stays code and the embed is a chip, not a live card.
  expect(replyRoot.querySelector("pre code.language-mermaid")?.textContent).toContain("A-->B")
  expect(replyRoot.querySelector("[data-embed]")).toBeNull()
  expect(replyRoot.querySelector("[data-link-chip][data-unresolved]")?.textContent).toBe("Runbook")
  expect(replyRoot.querySelector(".mermaid-diagram")).toBeNull()
  expect(docRoot.querySelector(".mermaid-diagram")).not.toBeNull()
  expect(docRoot.querySelector("[data-embed]")).not.toBeNull()
})
