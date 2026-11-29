/**
 * HTML export of a document as a plain string, with no DOM. The markup mirrors the editor's
 * `renderHTML` output so exported files look like the editor shows them.
 */
import { type JsonNode, attr, childrenOf, stringAttr } from "./json.ts"
import { isSafeHref } from "./sanitize.ts"

const escape = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")

const MARKS: Record<string, [string, string]> = {
  bold: ["<strong>", "</strong>"],
  italic: ["<em>", "</em>"],
  code: ["<code>", "</code>"],
  strike: ["<s>", "</s>"],
  underline: ["<u>", "</u>"],
  highlight: ["<mark>", "</mark>"],
}

const textHtml = (node: JsonNode): string => {
  let out = escape(node.text ?? "")
  for (const mark of node.marks ?? []) {
    const href = mark.attrs?.href
    if (mark.type === "link" && typeof href === "string" && isSafeHref(href)) {
      out = `<a href="${escape(href)}" rel="noopener noreferrer">${out}</a>`
      continue
    }
    const tags = MARKS[mark.type]
    if (tags !== undefined) out = `${tags[0]}${out}${tags[1]}`
  }
  return out
}

const inlineHtml = (node: JsonNode): string => {
  switch (node.type) {
    case "text":
      return textHtml(node)
    case "hardBreak":
      return "<br>"
    case "mention": {
      const label = stringAttr(node, "label", stringAttr(node, "id"))
      return `<span data-mention>@${escape(label)}</span>`
    }
    case "taskEmbed":
      return `<div data-task-embed>${escape(stringAttr(node, "taskId"))}</div>`
    case "fileAttachment":
      return `<div data-file-attachment>${escape(stringAttr(node, "name"))}</div>`
    case "wikilink":
      return `<span data-wikilink>${escape(stringAttr(node, "alias", stringAttr(node, "title")))}</span>`
    case "tag":
      return `<span data-tag>#${escape(stringAttr(node, "path"))}</span>`
    case "mathInline":
      return `<span data-math-inline>${escape(stringAttr(node, "latex"))}</span>`
    case "footnoteRef":
      return `<sup data-footnote-ref>${escape(stringAttr(node, "id"))}</sup>`
    default:
      return childrenOf(node).map(inlineHtml).join("")
  }
}

const wrap = (tag: string, inner: string, attrs = ""): string => `<${tag}${attrs}>${inner}</${tag}>`

const blockHtml = (node: JsonNode): string => {
  const inner = () => childrenOf(node).map(blockHtml).join("")
  switch (node.type) {
    case "doc":
      return inner()
    case "paragraph":
      return wrap("p", childrenOf(node).map(inlineHtml).join(""))
    case "heading":
      return wrap(`h${Number(attr(node, "level") ?? 1)}`, childrenOf(node).map(inlineHtml).join(""))
    case "callout": {
      const title = stringAttr(node, "title")
      const heading = title.length > 0 ? `<p data-callout-title>${escape(title)}</p>` : ""
      return wrap(
        "aside",
        `${heading}${inner()}`,
        ` data-callout data-type="${escape(stringAttr(node, "type"))}"`,
      )
    }
    case "mathBlock":
      return `<div data-math-block>${escape(stringAttr(node, "latex"))}</div>`
    case "embed":
      return `<div data-embed>${escape(stringAttr(node, "title"))}</div>`
    case "footnotes":
      return wrap("section", inner(), " data-footnotes")
    case "footnote":
      return wrap("div", inner(), ` data-footnote data-id="${escape(stringAttr(node, "id"))}"`)
    case "blockquote":
      return wrap("blockquote", inner())
    case "bulletList":
      return wrap("ul", inner())
    case "orderedList":
      return wrap("ol", inner(), ` start="${Number(attr(node, "start") ?? 1)}"`)
    case "listItem":
      return wrap("li", inner())
    case "taskList":
      return wrap("ul", inner(), ' data-type="taskList"')
    case "taskItem": {
      const checked = attr(node, "checked") === true ? " checked" : ""
      return wrap("li", inner(), ` data-type="taskItem"${checked}`)
    }
    case "codeBlock": {
      const language = stringAttr(node, "language")
      const body = childrenOf(node)
        .map((child) => escape(child.text ?? ""))
        .join("")
      const cls = language.length > 0 ? ` class="language-${escape(language)}"` : ""
      return wrap("pre", wrap("code", body, cls))
    }
    case "horizontalRule":
      return "<hr>"
    case "image":
      return `<img src="${escape(stringAttr(node, "src"))}" alt="${escape(stringAttr(node, "alt"))}">`
    case "table":
      return wrap("table", wrap("tbody", inner()))
    case "tableRow":
      return wrap("tr", inner())
    case "tableCell":
      return wrap("td", inner())
    case "tableHeader":
      return wrap("th", inner())
    default:
      return inlineHtml(node)
  }
}

/** HTML from Tiptap JSON. */
export const jsonToHtml = (json: JsonNode): string => blockHtml(json)
