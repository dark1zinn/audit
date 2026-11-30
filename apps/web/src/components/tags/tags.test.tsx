import "../../../test/dom.ts"
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { Editor } from "@tiptap/core"
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { Schema } from "effect"
import type { EntityId, ProjectId } from "@audit/domain/ids"
import { TagCount, TaggedItem, TagPath } from "@audit/domain/tags/schema"
import { apiRequests, serveApi } from "../../../test/api.ts"
import { editorOf, typeInto } from "../../../test/editor.ts"
import { renderWithProviders } from "../../../test/render.tsx"

// Dynamic: the Lingui macro mock in test/dom.ts must be installed before the import graph loads.
const { RichEditor } = await import("../task-panel/rich-editor.tsx")
const { RichText } = await import("../rich-text/rich-text.tsx")
const { TagField } = await import("./tag-field.tsx")
const { TagItems, TagTree, buildTagTree } = await import("./tags-pane.tsx")

const encodeCounts = Schema.encodeSync(Schema.Array(TagCount))
const encodeItems = Schema.encodeSync(Schema.Array(TaggedItem))
const encodePaths = Schema.encodeSync(Schema.Array(TagPath))

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}` as EntityId

beforeEach(() => serveApi(() => undefined))
afterEach(cleanup)

/** The inline nodes of every top-level block. */
const inline = (editor: Editor): unknown[] =>
  (editor.getJSON().content ?? []).flatMap((block) => block.content ?? [])

const renderEditor = async (tags: boolean) => {
  const view = await renderWithProviders(
    <RichEditor value={null} label="Description" tags={tags} />,
  )
  const editor = editorOf(await view.findByRole("textbox", { name: "Description" }))
  return { view, editor }
}

describe("#tag in task descriptions", () => {
  test("a typed #Area/Sub becomes a lowercased tag once a space or punctuation follows", async () => {
    const { editor } = await renderEditor(true)
    await typeInto(editor, "See #Area/Sub and #ops. Not #1 or C#x ")
    expect(inline(editor)).toEqual([
      { type: "text", text: "See " },
      { type: "tag", attrs: { path: "area/sub" } },
      { type: "text", text: " and " },
      { type: "tag", attrs: { path: "ops" } },
      { type: "text", text: ". Not #1 or C#x " },
    ])
  })

  test("comments and other editors without tags keep #words as text", async () => {
    const { editor } = await renderEditor(false)
    await typeInto(editor, "#area ")
    expect(inline(editor)).toEqual([{ type: "text", text: "#area " }])
  })

  test("typing # offers tags in use and a new one; picking one inserts it", async () => {
    serveApi(({ url }) =>
      url.pathname === "/api/tags/suggest"
        ? Response.json(encodePaths(["release/q3", "release/q4"]))
        : undefined,
    )
    const { view, editor } = await renderEditor(true)
    await typeInto(editor, "#rel")
    const menu = await view.findByRole("list", { name: "Tags" })
    await waitFor(() =>
      expect(
        within(menu)
          .getAllByRole("button")
          .map((button) => button.textContent),
      ).toEqual(["#release/q3", "#release/q4", "#relNew tag"]),
    )
    expect(apiRequests.at(-1)?.url.searchParams.get("q")).toBe("rel")
    fireEvent.mouseDown(within(menu).getByRole("button", { name: "#release/q3" }))
    expect(inline(editor)).toEqual([
      { type: "tag", attrs: { path: "release/q3" } },
      { type: "text", text: " " },
    ])
  })

  test("Enter inserts the highlighted tag, not the typed text", async () => {
    serveApi(({ url }) =>
      url.pathname === "/api/tags/suggest"
        ? Response.json(encodePaths(["release/q3", "release/q4"]))
        : undefined,
    )
    const { view, editor } = await renderEditor(true)
    await typeInto(editor, "#rel")
    const menu = await view.findByRole("list", { name: "Tags" })
    await waitFor(() => expect(within(menu).getAllByRole("button")).toHaveLength(3))
    // Through the editor's DOM, so every plugin's key handling runs in its real order.
    fireEvent.keyDown(editor.view.dom, { key: "ArrowDown" })
    await waitFor(() =>
      expect(
        within(menu).getByRole("button", { name: "#release/q4" }).getAttribute("aria-current"),
      ).toBe("true"),
    )
    fireEvent.keyDown(editor.view.dom, { key: "Enter" })
    expect(inline(editor)).toEqual([
      { type: "tag", attrs: { path: "release/q4" } },
      { type: "text", text: " " },
    ])
    expect(editor.getJSON().content).toHaveLength(1)
  })
})

describe("tag chips", () => {
  test("read-only text renders a tag as a chip opening the tag view", async () => {
    const view = await renderWithProviders(
      <RichText
        doc={{
          type: "doc",
          content: [{ type: "paragraph", content: [{ type: "tag", attrs: { path: "area/sub" } }] }],
        }}
      />,
    )
    const chip = await view.findByRole("link", { name: "Tag area/sub" })
    expect(chip.textContent).toBe("#area/sub")
    expect(chip.getAttribute("href")).toBe("/tags?tag=area%2Fsub")
  })
})

describe("tags in the editor", () => {
  test("clicking a tag opens the tag view, while editing too", async () => {
    const { baseExtensions } = await import("../docs/editor-extensions.ts")
    const { LinkNavigation } = await import("../editor/link-navigation.ts")
    const navigate = mock((_path: string) => undefined)
    const element = document.createElement("div")
    document.body.append(element)
    const editor = new Editor({
      element,
      extensions: [...baseExtensions, LinkNavigation.configure({ navigate })],
      content: {
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "tag", attrs: { path: "area/sub" } }] }],
      },
    })
    const chip = element.querySelector('[data-tag][data-path="area/sub"]')
    expect(chip?.textContent).toBe("#area/sub")
    fireEvent.click(chip as Element)
    expect(navigate).toHaveBeenCalledWith("/tags?tag=area%2Fsub")
    editor.destroy()
    element.remove()
  })
})

describe("task tag field", () => {
  test("adds a typed tag (normalised) and removes one", async () => {
    const onChange = mock((_tags: ReadonlyArray<string>) => undefined)
    const view = await renderWithProviders(
      <TagField tags={["ops"]} canEdit disabled={false} onChange={onChange} />,
    )
    const input = view.getByPlaceholderText("Add tag, e.g. area/sub")
    await userEvent.type(input, "#Area/Sub{Enter}")
    expect(onChange).toHaveBeenLastCalledWith(["ops", "area/sub"])

    await userEvent.type(input, "not valid")
    expect(view.getByText("Use letters, digits, _ and -, with / between levels.")).toBeTruthy()
    await userEvent.type(input, "{Enter}")
    expect(onChange).toHaveBeenCalledTimes(1)

    fireEvent.click(view.getByRole("button", { name: "Remove tag ops" }))
    expect(onChange).toHaveBeenLastCalledWith([])
  })

  test("read-only callers see the tags without editing controls", async () => {
    const view = await renderWithProviders(
      <TagField tags={["ops"]} canEdit={false} disabled={false} onChange={() => undefined} />,
    )
    expect(view.getByRole("link", { name: "Tag ops" })).toBeTruthy()
    expect(view.queryByRole("button", { name: "Remove tag ops" })).toBeNull()
    expect(view.queryByPlaceholderText("Add tag, e.g. area/sub")).toBeNull()
  })
})

describe("tags pane", () => {
  test("nests tags by level and keeps each node's doc and task counts", () => {
    const tree = buildTagTree([
      { path: "area", docs: 2, tasks: 1 },
      { path: "area/sub", docs: 1, tasks: 1 },
      { path: "ops", docs: 0, tasks: 3 },
    ])
    expect(tree).toEqual([
      {
        path: "area",
        name: "area",
        docs: 2,
        tasks: 1,
        children: [{ path: "area/sub", name: "sub", docs: 1, tasks: 1, children: [] }],
      },
      { path: "ops", name: "ops", docs: 0, tasks: 3, children: [] },
    ])
  })

  test("lists tags with counts and opens one; the tag view lists its docs and tasks", async () => {
    serveApi(({ url }) => {
      if (url.pathname === "/api/tags") {
        return Response.json(
          encodeCounts([
            { path: "area", docs: 1, tasks: 1 },
            { path: "area/sub", docs: 0, tasks: 1 },
          ]),
        )
      }
      if (url.pathname === "/api/tags/items" && url.searchParams.get("path") === "area") {
        return Response.json(
          encodeItems([
            {
              id: id(1),
              type: "doc",
              title: "Roadmap",
              projectId: null,
              projectKey: null,
              number: null,
              tags: ["area"],
              updatedAt: new Date(0),
            },
            {
              id: id(2),
              type: "task",
              title: "Ship it",
              projectId: id(3) as ProjectId,
              projectKey: "ENG",
              number: 7,
              tags: ["area/sub"],
              updatedAt: new Date(0),
            },
          ]),
        )
      }
      return undefined
    })
    const view = await renderWithProviders(
      <>
        <TagTree selected="area" />
        <TagItems path="area" />
      </>,
    )
    const nav = await view.findByRole("navigation", { name: "Tags" })
    const area = await within(nav).findByRole("link", { name: /#area/ })
    expect(area.getAttribute("aria-current")).toBe("page")
    expect(within(area).getByLabelText("1 docs")).toBeTruthy()
    expect(within(area).getByLabelText("1 tasks")).toBeTruthy()
    const sub = within(nav).getByRole("link", { name: /#sub/ })
    expect(sub.getAttribute("href")).toBe("/tags?tag=area%2Fsub")

    expect((await view.findByRole("link", { name: "Roadmap" })).getAttribute("href")).toBe(
      `/docs/${id(1)}`,
    )
    expect(view.getByRole("link", { name: "Ship it" }).getAttribute("href")).toBe("/p/ENG/t/7")
    expect(view.getByText("ENG-7")).toBeTruthy()
  })

  test("a viewer with no visible tagged items sees an empty state", async () => {
    serveApi(({ url }) =>
      url.pathname === "/api/tags/items" ? Response.json(encodeItems([])) : undefined,
    )
    const view = await renderWithProviders(<TagItems path="secret" />)
    expect(await view.findByText("Nothing you can see carries #secret.")).toBeTruthy()
  })
})
