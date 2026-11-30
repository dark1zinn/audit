import "../../../test/dom.ts"
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react"
import type { ChannelId } from "@audit/domain/ids"
import type { JsonNode } from "@audit/editor/json"
import { serveApi } from "../../../test/api.ts"
import { editorOf } from "../../../test/editor.ts"
import { renderWithProviders } from "../../../test/render.tsx"

/**
 * Mermaid lays diagrams out with browser geometry happy-dom does not have, so it is replaced by a
 * stand-in that records its configuration and returns hostile SVG: what is tested here is that
 * diagrams load on demand, are configured strictly and that whatever SVG comes back is sanitised.
 * The real library, and the `<style>` and `<script>` elements happy-dom cannot parse inside SVG,
 * are covered by the e2e suite.
 */
const configs: Array<Record<string, unknown>> = []
const hostileSvg = (
  id: string,
  label: string,
) => `<svg id="${id}" xmlns="http://www.w3.org/2000/svg">
<foreignObject><div xmlns="http://www.w3.org/1999/xhtml" onclick="alert(1)">html label</div></foreignObject>
<a href="javascript:alert(1)"><text>link</text></a>
<image href="https://evil.example/i.png"/>
<use href="https://evil.example/sprite.svg#x"/>
<g class="node" onload="alert(1)" style="fill: url('https://evil.example/s.png')"><text>${label}</text></g>
<path marker-end="url(#arrow)" style="stroke: red; fill: url(#gradient)" d="M0 0"/>
</svg>`
mock.module("mermaid", () => ({
  default: {
    initialize: (config: Record<string, unknown>) => configs.push(config),
    render: async (id: string, source: string) => {
      if (source.includes("oops")) throw new Error("Parse error on line 2")
      return { svg: hostileSvg(id, source.split("\n")[1]?.trim() ?? "") }
    },
  },
}))

// happy-dom's `Node.prototype.nodeName` getter returns "" (subclasses define the real one), and
// DOMPurify reads names through it, which empties every SVG. Browsers return the element's name.
const baseNodeName = Object.getOwnPropertyDescriptor(Node.prototype, "nodeName")
Object.defineProperty(Node.prototype, "nodeName", {
  configurable: true,
  get(this: Node) {
    for (
      let proto: object | null = Object.getPrototypeOf(this);
      proto !== null && proto !== Node.prototype;
      proto = Object.getPrototypeOf(proto)
    ) {
      const own = Object.getOwnPropertyDescriptor(proto, "nodeName")
      if (own?.get !== undefined) return own.get.call(this)
    }
    return baseNodeName?.get?.call(this)
  },
})

// Dynamic: the Lingui macro mock in test/dom.ts must be installed before the import graph loads.
const { RichText } = await import("../rich-text/rich-text.tsx")
const { RichEditor } = await import("../task-panel/rich-editor.tsx")
const { Composer } = await import("../chat/composer.tsx")
const { localCss } = await import("./mermaid.tsx")

const doc = (...content: JsonNode[]): JsonNode => ({ type: "doc", content })
const code = (language: string, text: string): JsonNode => ({
  type: "codeBlock",
  attrs: { language },
  content: [{ type: "text", text }],
})
const paragraph = (text: string): JsonNode => ({
  type: "paragraph",
  content: [{ type: "text", text }],
})

beforeEach(() => serveApi(() => undefined))
afterEach(cleanup)

describe("Mermaid in the read-only renderer", () => {
  // First in the file: nothing has asked for Mermaid yet.
  test("chat (compact) keeps Mermaid as code and never loads the library", async () => {
    const view = await renderWithProviders(
      <RichText doc={doc(code("mermaid", "graph TD\n  A --> B"))} variant="compact" />,
    )
    expect(view.container.querySelector("pre code.language-mermaid")?.textContent).toBe(
      "graph TD\n  A --> B",
    )
    await act(() => Bun.sleep(20))
    expect(configs).toHaveLength(0)
    expect(view.container.querySelector(".mermaid-diagram")).toBeNull()
  })

  test("a mermaid block becomes a diagram, drawn with the strict configuration", async () => {
    const view = await renderWithProviders(
      <RichText doc={doc(code("mermaid", "graph TD\n  Start"), code("ts", "const a = 1"))} />,
    )
    // The source shows until the diagram is ready.
    expect(view.container.querySelector(".mermaid-diagram code")?.textContent).toBe(
      "graph TD\n  Start",
    )
    await waitFor(() => expect(view.container.querySelector(".mermaid-diagram svg")).not.toBeNull())
    expect(view.container.querySelector("pre code.language-ts")?.textContent).toBe("const a = 1")
    const config = configs.at(-1) ?? {}
    expect(config["securityLevel"]).toBe("strict")
    expect(config["htmlLabels"]).toBe(false)
    expect(config["flowchart"]).toEqual({ htmlLabels: false })
    expect(config["startOnLoad"]).toBe(false)
    // A diagram's own `%%{init}%%` directive cannot loosen any of it.
    expect(config["secure"]).toEqual(
      expect.arrayContaining(["securityLevel", "htmlLabels", "flowchart", "themeCSS"]),
    )
  })

  test("the SVG is sanitised: no HTML, links, external images, handlers or remote CSS", async () => {
    const view = await renderWithProviders(
      <RichText doc={doc(code("mermaid", "graph TD\n  <img src=x onerror=alert(1)>"))} />,
    )
    const svg = await waitFor(() => {
      const element = view.container.querySelector(".mermaid-diagram svg")
      expect(element).not.toBeNull()
      return element as SVGSVGElement
    })
    expect(svg.querySelector("g text")).not.toBeNull()
    expect(svg.querySelector("foreignObject, a, image, use, img, div")).toBeNull()
    for (const element of svg.querySelectorAll("*")) {
      for (const { name } of element.attributes) expect(name.startsWith("on")).toBe(false)
    }
    expect(svg.innerHTML).not.toContain("evil.example")
    expect(svg.innerHTML).not.toContain("javascript:")
    // In-document references (arrow markers, gradients) survive.
    const path = svg.querySelector("path")
    expect(path?.getAttribute("marker-end")).toBe("url(#arrow)")
    expect(path?.getAttribute("style")).toBe("stroke: red; fill: url(#gradient)")
  })

  test("stylesheets keep in-document references and lose everything that fetches", () => {
    expect(
      localCss(
        "@import url(https://evil.example/x.css); .a { fill: url(#g); background: url( 'https://evil.example/t.png' ) } .b { width: expression(alert(1)) }",
      ),
    ).toBe(" .a { fill: url(#g); background: none } .b { width: (alert(1)) }")
  })

  test("a diagram that does not parse shows its source and the error; the rest renders", async () => {
    const view = await renderWithProviders(
      <RichText doc={doc(code("mermaid", "graph TD\n  oops -->"), paragraph("after"))} />,
    )
    await waitFor(() =>
      expect(
        view.container.querySelector("[data-mermaid-error] .mermaid-error-message"),
      ).not.toBeNull(),
    )
    const broken = view.container.querySelector("[data-mermaid-error]")
    expect(broken?.querySelector("code")?.textContent).toBe("graph TD\n  oops -->")
    expect(broken?.textContent).toContain("Parse error on line 2")
    expect(view.getByText("after")).toBeDefined()
  })
})

/** The task description editor: the docs extensions inside React. */
const renderEditor = async (content: JsonNode) => {
  const view = await renderWithProviders(
    <RichEditor value={content as never} label="Description" />,
  )
  const editor = editorOf(await view.findByRole("textbox", { name: "Description" }))
  return { view, editor }
}

describe("Mermaid while editing", () => {
  test("the diagram replaces its source; the toggle switches between source and diagram", async () => {
    const { view, editor } = await renderEditor(
      doc(paragraph("intro"), code("mermaid", "graph TD\n  Edit"), paragraph("outro")),
    )
    const pre = () => view.container.querySelector("pre") as HTMLElement
    await waitFor(() => expect(view.container.querySelector(".mermaid-preview svg")).not.toBeNull())
    expect(pre().classList.contains("mermaid-source-hidden")).toBe(true)

    fireEvent.click(view.getByRole("button", { name: "Edit diagram source" }))
    expect(pre().classList.contains("mermaid-source-hidden")).toBe(false)
    expect(editor.state.selection.$from.parent.type.name).toBe("codeBlock")
    expect(view.container.querySelector(".mermaid-preview svg")).toBeNull()

    fireEvent.click(view.getByRole("button", { name: "Show diagram" }))
    expect(pre().classList.contains("mermaid-source-hidden")).toBe(true)
    expect(editor.state.selection.$from.parent.textContent).toBe("outro")
    await waitFor(() => expect(view.container.querySelector(".mermaid-preview svg")).not.toBeNull())
  })

  test("an edited source draws the new diagram when the caret leaves", async () => {
    const { view, editor } = await renderEditor(
      doc(code("mermaid", "graph TD\n  One"), paragraph("x")),
    )
    await waitFor(() =>
      expect(view.container.querySelector(".mermaid-preview text")?.textContent).toBe("One"),
    )
    act(() => {
      // The end of the source: the block opens at 0, its text is 14 characters long.
      editor.chain().focus(15).insertContent("Two").run()
    })
    expect(view.container.querySelector(".mermaid-preview svg")).toBeNull()
    act(() => {
      editor.commands.setTextSelection(editor.state.doc.content.size - 1)
    })
    await waitFor(() =>
      expect(view.container.querySelector(".mermaid-preview text")?.textContent).toBe("OneTwo"),
    )
  })

  test("chat keeps Mermaid as code", async () => {
    const view = await renderWithProviders(
      <Composer
        channelId={"00000000-0000-4000-8000-000000000009" as ChannelId}
        placeholder="Message"
        submitLabel="Send"
        initial={doc(code("mermaid", "graph TD\n  Chat")) as never}
        onSubmit={async () => undefined}
      />,
    )
    await view.findByRole("textbox", { name: "Message" })
    expect(view.container.querySelector("pre")?.classList.contains("mermaid-source-hidden")).toBe(
      false,
    )
    expect(view.container.querySelector(".mermaid-preview")).toBeNull()
  })
})
