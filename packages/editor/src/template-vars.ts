/**
 * Template variables: `{{date}}`, `{{time}}`, `{{title}}`, `{{user}}` and `{{project}}` in a
 * template's text are replaced when a doc is created from it. Unknown names, and variables with no
 * value (`{{project}}` in the space), are left as typed so nothing is silently lost.
 */
import type { JsonNode } from "./json.ts"

export const TEMPLATE_VARIABLES = ["date", "time", "title", "user", "project"] as const
export type TemplateVariable = (typeof TEMPLATE_VARIABLES)[number]

export type TemplateVars = Partial<Readonly<Record<TemplateVariable, string>>>

const VARIABLE = /\{\{\s*([a-z]+)\s*\}\}/g

const isVariable = (name: string): name is TemplateVariable =>
  (TEMPLATE_VARIABLES as ReadonlyArray<string>).includes(name)

/** `text` with every known variable that has a value replaced. */
export const fillTemplateText = (text: string, vars: TemplateVars): string =>
  text.replace(
    VARIABLE,
    (whole, name: string) => (isVariable(name) ? vars[name] : undefined) ?? whole,
  )

/**
 * A copy of `node` with the variables in its text filled in. Text nodes whose text becomes empty
 * are dropped, since ProseMirror rejects empty text nodes.
 */
export const applyTemplateVars = (node: JsonNode, vars: TemplateVars): JsonNode => {
  if (node.type === "text" && typeof node.text === "string") {
    return { ...node, text: fillTemplateText(node.text, vars) }
  }
  if (node.content === undefined) return node
  return {
    ...node,
    content: node.content
      .map((child) => applyTemplateVars(child, vars))
      .filter((child) => child.type !== "text" || child.text !== ""),
  }
}

const pad = (value: number) => String(value).padStart(2, "0")

/**
 * `{{date}}` (`YYYY-MM-DD`) and `{{time}}` (`HH:mm`, 24-hour) for `now` in `timeZone`, the
 * Obsidian defaults. An unknown time zone falls back to UTC.
 */
export const clockVars = (
  now: Date,
  timeZone: string,
): { readonly date: string; readonly time: string } => {
  let parts: ReadonlyArray<Intl.DateTimeFormatPart>
  try {
    parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      hourCycle: "h23",
    }).formatToParts(now)
  } catch {
    return clockVars(now, "UTC")
  }
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((item) => item.type === type)?.value ?? 0)
  return {
    date: `${part("year")}-${pad(part("month"))}-${pad(part("day"))}`,
    time: `${pad(part("hour"))}:${pad(part("minute"))}`,
  }
}
