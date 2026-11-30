import "../../../test/dom.ts"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Editor } from "@tiptap/core"
import { EditorContent, useEditor, type JSONContent } from "@tiptap/react"
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react"
import type { JsonNode } from "@audit/editor/json"
import { serveApi } from "../../../test/api.ts"
import { blocksOf, editorOf, typeInto } from "../../../test/editor.ts"
import { renderWithProviders } from "../../../test/render.tsx"
import { resetKatexLoader } from "./math.tsx"

// Dynamic: the Lingui macro mock in test/dom.ts must be installed before the import graph loads.
const { RichText } = await import("../rich-text/rich-text.tsx")
const { RichEditor } = await import("../task-panel/rich-editor.tsx")
const { baseExtensions } = await import("../docs/editor-extensions.ts")

const doc = (...content: JsonNode[]): JsonNode => ({ type: "doc", content })
const paragraph = (...content: JsonNode[]): JsonNode => ({ type: "paragraph", content })
const inline = (latex: string): JsonNode => ({ type: "mathInline", attrs: { latex } })
const block = (latex: string): JsonNode => ({ type: "mathBlock", attrs: { latex } })

const created: Editor[] = []
beforeEach(() => serveApi(() => undefined))
afterEach(() => {
  cleanup()
  for (const editor of created.splice(0)) {
    editor.view.dom.parentElement?.remove()
    editor.destroy()
  }
})

const renderDoc = (node: JsonNode) => renderWithProviders(<RichText doc={node} />)

describe("math in the read-only renderer", () => {
  test("shows the TeX source until KaTeX has loaded, then the formula", async () => {
    // Another test file may have loaded KaTeX in this process already: start from a cold loader.
    resetKatexLoader()
    const view = await renderDoc(doc(paragraph({ type: "text", text: "Area " }, inline("x^2"))))
    const formula = view.container.querySelector(".math-inline")
    expect(formula?.classList.contains("math-source")).toBe(true)
    expect(formula?.textContent).toBe("x^2")
    await waitFor(() => expect(view.container.querySelector(".math-inline .katex")).not.toBeNull())
    // MathML is kept for screen readers, with the source as its annotation.
    expect(view.container.querySelector("annotation")?.textContent).toBe("x^2")
  })

  test("display math renders as a display formula", async () => {
    const view = await renderDoc(doc(block("\\sum_{i=1}^n i")))
    await waitFor(() =>
      expect(view.container.querySelector(".math-block .katex-display")).not.toBeNull(),
    )
  })

  test("a formula that does not parse shows its source and error; the rest still renders", async () => {
    const view = await renderDoc(
      doc(
        block("\\frac{1"),
        paragraph(inline("\\badcommand")),
        paragraph(inline("y")),
        paragraph({ type: "text", text: "after" }),
      ),
    )
    await waitFor(() =>
      expect(view.container.querySelectorAll("[data-math-error]")).toHaveLength(2),
    )
    const [display, inlineError] = view.container.querySelectorAll("[data-math-error]")
    expect(display?.querySelector("code")?.textContent).toBe("\\frac{1")
    expect(display?.querySelector(".math-error-message")?.textContent).toContain(
      "KaTeX parse error",
    )
    expect(inlineError?.textContent).toBe("\\badcommand")
    expect(inlineError?.getAttribute("title")).toContain("Undefined control sequence")
    expect(view.container.querySelector(".math-inline .katex")).not.toBeNull()
    expect(view.getByText("after")).toBeDefined()
  })

  test("formulas cannot add links, images, attributes or markup", async () => {
    const hostile = [
      "\\href{javascript:alert(1)}{x}",
      "\\url{javascript:alert(1)}",
      "\\includegraphics{https://evil.example/x.png}",
      "\\htmlData{onerror=alert(1)}{x}",
      '\\htmlId{x" onmouseover="alert(1)}{x}',
      "\\htmlStyle{background:url(https://evil.example)}{x}",
      "\\text{<img src=x onerror=alert(1)>}",
      "<script>alert(1)</script>",
    ]
    const view = await renderDoc(doc(...hostile.map((latex) => paragraph(inline(latex)))))
    await waitFor(() =>
      expect(view.container.querySelectorAll(".math-inline .katex, [data-math-error]").length).toBe(
        hostile.length,
      ),
    )
    const root = view.container
    expect(root.querySelector("a, img, script, [href], [src], [onerror], [onmouseover]")).toBeNull()
    // The source survives only as text (the MathML annotation); no style loads anything.
    for (const styled of root.querySelectorAll("[style]")) {
      expect(styled.getAttribute("style")).not.toContain("url(")
    }
    expect(root.querySelector("[id='x']")).toBeNull()
  })

  test("runaway macros and huge sizes are refused", async () => {
    const started = performance.now()
    const view = await renderDoc(
      doc(paragraph(inline("\\def\\a{\\a\\a}\\a")), paragraph(inline("\\rule{9999em}{9999em}"))),
    )
    await waitFor(() =>
      expect(
        view.container.querySelectorAll(".math-inline .katex, [data-math-error]"),
      ).toHaveLength(2),
    )
    expect(performance.now() - started).toBeLessThan(5000)
    const expansion = view.container.querySelector("[data-math-error]")
    expect(expansion?.getAttribute("title")).toContain("Too many expansions")
    const rule = view.container.querySelector(".katex .katex-rule") as HTMLElement | null
    expect(Number.parseFloat(rule?.style.borderRightWidth ?? "Infinity")).toBeLessThanOrEqual(20)
  })
})

/** A docs-extension editor outside React, for input rules (node views need `EditorContent`). */
const plainEditor = () => {
  const element = document.createElement("div")
  document.body.append(element)
  const editor = new Editor({ element, extensions: baseExtensions })
  created.push(editor)
  return editor
}

const firstBlock = (editor: Editor) => editor.getJSON().content?.[0] as JsonNode | undefined

describe("typing math", () => {
  test("$x^2$ becomes an inline formula", async () => {
    const editor = plainEditor()
    await typeInto(editor, "Area $x^2$ m")
    expect(firstBlock(editor)?.content).toEqual([
      { type: "text", text: "Area " },
      { type: "mathInline", attrs: { latex: "x^2" } },
      { type: "text", text: " m" },
    ])
  })

  test("prices, spaced dollars and escaped dollars stay text", async () => {
    const editor = plainEditor()
    await typeInto(editor, "from $5 to $6 or $ x$ or \\$y$ or $$")
    expect(firstBlock(editor)?.content).toEqual([
      { type: "text", text: "from $5 to $6 or $ x$ or \\$y$ or $$" },
    ])
  })

  test("$$a+b$$ on its own line becomes display math", async () => {
    const editor = plainEditor()
    await typeInto(editor, "$$a+b$$")
    expect(blocksOf(editor).map(([type]) => type)).toEqual(["mathBlock", "paragraph"])
    expect(firstBlock(editor)?.attrs?.["latex"]).toBe("a+b")
  })

  test("$$ and Enter, or $$ and a space, opens an empty display formula", async () => {
    for (const opener of ["$$\n", "$$ "]) {
      const editor = plainEditor()
      await typeInto(editor, opener)
      expect(firstBlock(editor)?.type).toBe("mathBlock")
      expect(firstBlock(editor)?.attrs?.["latex"]).toBe("")
    }
  })

  test("$ inside inline code stays code", async () => {
    const editor = plainEditor()
    editor.commands.toggleCode()
    await typeInto(editor, "a $x$")
    expect(editor.getJSON().content?.[0]?.content?.[0]?.marks?.[0]?.type).toBe("code")
    expect(editor.getJSON().content?.[0]?.content?.some((node) => node.type === "mathInline")).toBe(
      false,
    )
  })
})

/** The task description editor: the docs extensions inside React, so node views render. */
const renderEditor = async (content: JsonNode) => {
  const view = await renderWithProviders(
    <RichEditor value={content as never} label="Description" />,
  )
  const editor = editorOf(await view.findByRole("textbox", { name: "Description" }))
  return { view, editor }
}

/** A read-only docs editor, as in reading mode. */
const ReadOnly = () => {
  const editor = useEditor({
    extensions: baseExtensions,
    content: doc(paragraph(inline("z")), block("w")) as JSONContent,
    editable: false,
    immediatelyRender: false,
  })
  return editor === null ? null : <EditorContent editor={editor} />
}

describe("editing a formula", () => {
  test("clicking a formula opens its TeX; Enter saves it and Escape leaves it unchanged", async () => {
    const { view, editor } = await renderEditor(doc(paragraph(inline("x^2"))))
    const rendered = await waitFor(() => {
      const element = view.container.querySelector(".math-inline .katex")
      expect(element).not.toBeNull()
      return element as HTMLElement
    })
    fireEvent.click(rendered)
    const source = (await view.findByRole("textbox", { name: "Formula (TeX)" })) as HTMLInputElement
    expect(source.value).toBe("x^2")
    fireEvent.input(source, { target: { value: "y^3" } })
    fireEvent.keyDown(source, { key: "Enter" })
    expect(firstBlock(editor)?.content?.[0]?.attrs?.["latex"]).toBe("y^3")

    fireEvent.click(
      await waitFor(() => view.container.querySelector(".math-inline") as HTMLElement),
    )
    const again = (await view.findByRole("textbox", { name: "Formula (TeX)" })) as HTMLInputElement
    fireEvent.input(again, { target: { value: "\\broken{" } })
    fireEvent.keyDown(again, { key: "Escape" })
    expect(view.queryByRole("textbox", { name: "Formula (TeX)" })).toBeNull()
    expect(firstBlock(editor)?.content?.[0]?.attrs?.["latex"]).toBe("y^3")
  })

  test("display math previews while typing and saves on Ctrl+Enter; an emptied formula is removed", async () => {
    const { view, editor } = await renderEditor(
      doc(block(""), paragraph({ type: "text", text: "next" })),
    )
    // An empty formula opens its source straight away.
    const source = (await view.findByRole("textbox", {
      name: "Formula (TeX)",
    })) as HTMLTextAreaElement
    fireEvent.input(source, { target: { value: "\\sqrt{2}" } })
    await waitFor(() =>
      expect(view.container.querySelector(".math-editor .katex-display")).not.toBeNull(),
    )
    fireEvent.keyDown(source, { key: "Enter" })
    expect(view.queryByRole("textbox", { name: "Formula (TeX)" })).not.toBeNull()
    fireEvent.keyDown(source, { key: "Enter", ctrlKey: true })
    expect(firstBlock(editor)?.attrs?.["latex"]).toBe("\\sqrt{2}")

    fireEvent.click(await waitFor(() => view.container.querySelector(".math-block") as HTMLElement))
    const again = (await view.findByRole("textbox", {
      name: "Formula (TeX)",
    })) as HTMLTextAreaElement
    fireEvent.input(again, { target: { value: "  " } })
    fireEvent.blur(again)
    expect(blocksOf(editor)).toEqual([["paragraph", "next"]])
  })

  test("Enter on a selected formula opens its source", async () => {
    const { view, editor } = await renderEditor(doc(paragraph(inline("a"))))
    await waitFor(() => expect(view.container.querySelector(".math-inline .katex")).not.toBeNull())
    act(() => {
      editor.commands.setNodeSelection(1)
      editor.commands.keyboardShortcut("Enter")
    })
    expect(
      ((await view.findByRole("textbox", { name: "Formula (TeX)" })) as HTMLInputElement).value,
    ).toBe("a")
  })

  test("the read-only renderer never opens a formula's source", async () => {
    const view = await renderWithProviders(<RichText doc={doc(paragraph(inline("z")))} />)
    await waitFor(() => expect(view.container.querySelector(".math-inline .katex")).not.toBeNull())
    fireEvent.click(view.container.querySelector(".math-inline") as HTMLElement)
    expect(view.queryByRole("textbox")).toBeNull()
  })

  test("a read-only editor (reading mode) renders formulas without opening them", async () => {
    const view = await renderWithProviders(<ReadOnly />)
    await waitFor(() => expect(view.container.querySelectorAll(".katex")).toHaveLength(2))
    fireEvent.click(view.container.querySelector(".math-inline") as HTMLElement)
    fireEvent.click(view.container.querySelector(".math-block") as HTMLElement)
    expect(view.queryByRole("textbox", { name: "Formula (TeX)" })).toBeNull()
  })
})
