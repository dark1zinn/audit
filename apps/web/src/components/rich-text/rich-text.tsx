import { Fragment, useId, useMemo, type ReactNode } from "react"
import { useRouter } from "@tanstack/react-router"
import type { EntityId, TaskId } from "@audit/domain/ids"
import type { RichDoc } from "@audit/domain/tasks/schema"
import { STORED_FILE_SRC } from "@audit/editor/extensions"
import { attr, childrenOf, isJsonNode, stringAttr, type JsonNode } from "@audit/editor/json"
import { markdownToJson } from "@audit/editor/markdown"
import { followLink, linkTarget } from "../../lib/links.ts"
import { EntityChip } from "../mentions/entity-chip.tsx"
import { WikilinkChip } from "../mentions/wikilink-chip.tsx"
import { FileAttachmentCard, TaskEmbedCard } from "../docs/nodes.tsx"
import { MathTex } from "../blocks/math.tsx"
import { MermaidDiagram } from "../blocks/mermaid.tsx"
import { TagChip } from "../tags/tag-chip.tsx"

/**
 * `doc`: everything the dialect has (docs reading mode, task and event descriptions, previews).
 * `compact`: the chat subset with a tight rhythm: no live embeds (they render as links) and no
 * diagrams (code stays code). Chat messages, comments and AI replies use it.
 */
export type RichTextVariant = "doc" | "compact"

interface Context {
  readonly variant: RichTextVariant
  readonly navigate: (path: string) => void
}

/**
 * A link mark: app routes navigate inside the SPA, other sites open in a new tab without access
 * to this window, and unsafe destinations render as plain text.
 */
const RichLink = ({
  href,
  context,
  children,
}: {
  readonly href: string
  readonly context: Context
  readonly children: ReactNode
}) => {
  const target = linkTarget(href)
  if (target === null) return <>{children}</>
  if (target.kind === "external") {
    return (
      <a
        href={target.href}
        className="rich-link"
        {...(target.newTab ? { target: "_blank", rel: "noopener noreferrer" } : {})}
      >
        {children}
      </a>
    )
  }
  return (
    <a
      href={target.kind === "app" ? target.path : target.href}
      className="rich-link"
      onClick={(event) => {
        // Modified clicks keep the browser behaviour (new tab, new window, download).
        const modified = event.metaKey || event.ctrlKey || event.shiftKey || event.altKey
        if (target.kind !== "app" || event.button !== 0 || modified) return
        event.preventDefault()
        followLink(target, context.navigate)
      }}
    >
      {children}
    </a>
  )
}

/** Wraps text in its marks; the link goes outermost so the whole styled run is clickable. */
const renderMarks = (node: JsonNode, context: Context): ReactNode => {
  const marks = node.marks ?? []
  let content: ReactNode = node.text ?? ""
  for (const mark of marks) {
    switch (mark.type) {
      case "bold":
        content = <strong>{content}</strong>
        break
      case "italic":
        content = <em>{content}</em>
        break
      case "strike":
        content = <s>{content}</s>
        break
      case "underline":
        content = <u>{content}</u>
        break
      case "code":
        content = <code>{content}</code>
        break
      case "highlight":
        content = <mark>{content}</mark>
        break
    }
  }
  const link = marks.find((mark) => mark.type === "link")
  const href = link?.attrs?.["href"]
  return typeof href === "string" ? (
    <RichLink href={href} context={context}>
      {content}
    </RichLink>
  ) : (
    content
  )
}

/** A task item in the editor's DOM shape; the read-only checkbox is named by the item's text. */
const TaskItem = ({
  checked,
  children,
}: {
  readonly checked: boolean
  readonly children: ReactNode
}) => {
  const id = useId()
  return (
    <li data-type="taskItem" data-checked={checked ? "true" : "false"}>
      <span data-task-check="">
        <input type="checkbox" checked={checked} disabled readOnly aria-labelledby={id} />
      </span>
      <div id={id}>{children}</div>
    </li>
  )
}

const renderNodes = (nodes: ReadonlyArray<JsonNode>, context: Context, key: string): ReactNode[] =>
  nodes.map((node, index) => renderNode(node, context, `${key}.${index}`))

const renderChildren = (node: JsonNode, context: Context, key: string): ReactNode[] =>
  renderNodes(childrenOf(node), context, key)

const HEADINGS = ["h1", "h2", "h3", "h4", "h5", "h6"] as const

/** Optional string attributes rendered as `data-*`, as the editor's `renderHTML` does. */
const dataAttrs = (node: JsonNode, names: ReadonlyArray<string>) => {
  const out: Record<string, string> = {}
  for (const name of names) {
    const value = attr(node, name)
    if (typeof value === "string" && value !== "") out[`data-${name}`] = value
  }
  return out
}

/**
 * Wikilink and embed targets as the editor renders them (default attribute rendering): an
 * unresolved link has no `targetid`, which the styles dim. Wave 2 turns these into real links.
 */
const targetAttrs = (node: JsonNode) => {
  const targetId = stringAttr(node, "targetId")
  return {
    targettype: stringAttr(node, "targetType", "doc"),
    title: stringAttr(node, "title"),
    ...(targetId === "" ? {} : { targetid: targetId }),
  }
}

const span = (node: JsonNode, name: string) => {
  const value = attr(node, name)
  return typeof value === "number" && Number.isInteger(value) && value > 1 ? value : undefined
}

function renderNode(node: JsonNode, context: Context, key: string): ReactNode {
  const children = () => renderChildren(node, context, key)
  switch (node.type) {
    case "text":
      return <Fragment key={key}>{renderMarks(node, context)}</Fragment>
    case "paragraph":
      return <p key={key}>{children()}</p>
    case "heading": {
      const level = Number(attr(node, "level"))
      const Tag =
        HEADINGS[Math.min(Math.max(Number.isInteger(level) ? level : 1, 1), 6) - 1] ?? "h1"
      return (
        <Tag key={key} {...dataAttrs(node, ["id"])}>
          {children()}
        </Tag>
      )
    }
    case "blockquote":
      return <blockquote key={key}>{children()}</blockquote>
    case "bulletList":
      return <ul key={key}>{children()}</ul>
    case "orderedList": {
      const start = Number(attr(node, "start"))
      return (
        <ol key={key} {...(Number.isInteger(start) && start !== 1 ? { start } : {})}>
          {children()}
        </ol>
      )
    }
    case "listItem":
      return <li key={key}>{children()}</li>
    case "taskList":
      return (
        <ul key={key} data-type="taskList">
          {children()}
        </ul>
      )
    case "taskItem":
      return (
        <TaskItem key={key} checked={attr(node, "checked") === true}>
          {children()}
        </TaskItem>
      )
    case "codeBlock": {
      const language = stringAttr(node, "language")
      const code = childrenOf(node)
        .map((child) => child.text ?? "")
        .join("")
      if (language === "mermaid" && context.variant === "doc" && code.trim() !== "") {
        return <MermaidDiagram key={key} source={code} />
      }
      return (
        <pre key={key}>
          <code {...(language === "" ? {} : { className: `language-${language}` })}>{code}</code>
        </pre>
      )
    }
    case "horizontalRule":
      return <hr key={key} />
    case "hardBreak":
      return <br key={key} />
    case "image": {
      const src = stringAttr(node, "src")
      if (!STORED_FILE_SRC.test(src)) return null
      return <img key={key} src={src} alt={stringAttr(node, "alt")} loading="lazy" />
    }
    case "table":
      return (
        <div key={key} className="rich-table">
          <table>
            <tbody>{children()}</tbody>
          </table>
        </div>
      )
    case "tableRow":
      return <tr key={key}>{children()}</tr>
    case "tableHeader":
    case "tableCell": {
      const Cell = node.type === "tableHeader" ? "th" : "td"
      return (
        <Cell key={key} colSpan={span(node, "colspan")} rowSpan={span(node, "rowspan")}>
          {children()}
        </Cell>
      )
    }
    case "callout":
      return (
        <aside
          key={key}
          data-callout=""
          data-type={stringAttr(node, "type", "note")}
          {...dataAttrs(node, ["title"])}
          {...(attr(node, "foldable") === true ? { "data-foldable": "" } : {})}
          {...(attr(node, "foldable") === true && attr(node, "folded") === true
            ? { "data-folded": "" }
            : {})}
        >
          {children()}
        </aside>
      )
    case "mention":
      return (
        <EntityChip
          key={key}
          id={stringAttr(node, "id") as EntityId}
          type={stringAttr(node, "type")}
          label={stringAttr(node, "label", stringAttr(node, "id"))}
        />
      )
    case "taskEmbed": {
      const taskId = stringAttr(node, "taskId")
      return context.variant === "compact" ? (
        <p key={key}>
          <EntityChip id={taskId as EntityId} type="task" label={taskId} />
        </p>
      ) : (
        <TaskEmbedCard key={key} taskId={taskId as TaskId} />
      )
    }
    case "fileAttachment":
      return (
        <FileAttachmentCard
          key={key}
          fileId={stringAttr(node, "fileId")}
          name={stringAttr(node, "name", "file")}
          size={Number(attr(node, "size") ?? 0)}
        />
      )
    case "footnoteRef":
      return (
        <sup key={key} data-footnote-ref="" {...dataAttrs(node, ["id"])}>
          {stringAttr(node, "id")}
        </sup>
      )
    case "footnotes":
      return (
        <section key={key} data-footnotes="">
          {children()}
        </section>
      )
    case "footnote":
      return (
        <div key={key} data-footnote="" {...dataAttrs(node, ["id"])}>
          {children()}
        </div>
      )
    case "mathInline":
      return <MathTex key={key} latex={stringAttr(node, "latex")} display={false} />
    case "mathBlock":
      return <MathTex key={key} latex={stringAttr(node, "latex")} display />
    case "wikilink":
      return (
        <WikilinkChip
          key={key}
          attrs={{
            targetType: stringAttr(node, "targetType", "doc"),
            targetId: stringAttr(node, "targetId") || null,
            anchor: stringAttr(node, "anchor") || null,
            alias: stringAttr(node, "alias") || null,
            title: stringAttr(node, "title"),
          }}
        />
      )
    case "embed":
      return context.variant === "compact" ? (
        <p key={key}>
          <span data-wikilink="" {...targetAttrs(node)}>
            {stringAttr(node, "title")}
          </span>
        </p>
      ) : (
        <div key={key} data-embed="" {...targetAttrs(node)}>
          {stringAttr(node, "title")}
        </div>
      )
    case "tag":
      return <TagChip key={key} path={stringAttr(node, "path")} />
    default:
      // A node this renderer does not know yet keeps its content rather than vanishing.
      return childrenOf(node).length === 0 ? null : <div key={key}>{children()}</div>
  }
}

/**
 * The read-only renderer for stored rich text (ProseMirror JSON). Every surface that shows rich text
 * without editing it uses this, so the dialect renders the same everywhere; the editors share the
 * `rich-text` styles. It builds plain DOM, not an editor instance, so long chat lists stay cheap.
 */
export function RichText({
  doc,
  variant = "doc",
  className,
}: {
  readonly doc: RichDoc | JsonNode | null
  readonly variant?: RichTextVariant
  readonly className?: string | undefined
}) {
  const router = useRouter()
  const root = isJsonNode(doc) ? doc : null
  if (root === null) return null
  const context: Context = {
    variant,
    navigate: (path) => void router.navigate({ href: path }),
  }
  const classes = ["rich-text", variant === "compact" ? "rich-text-compact" : "", className ?? ""]
  return (
    <div className={classes.filter((name) => name !== "").join(" ")}>
      {renderChildren(root, context, "n")}
    </div>
  )
}

/** Markdown text (AI replies) parsed into the dialect and rendered like any other rich text. */
export function MarkdownText({
  markdown,
  variant = "compact",
  className,
}: {
  readonly markdown: string
  readonly variant?: RichTextVariant
  readonly className?: string | undefined
}) {
  const doc = useMemo(() => markdownToJson(markdown), [markdown])
  return <RichText doc={doc} variant={variant} className={className} />
}
