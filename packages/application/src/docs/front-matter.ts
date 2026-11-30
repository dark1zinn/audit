/**
 * A doc's aliases, tags and typed properties as YAML front matter, both ways. Export writes them in
 * the flat subset Obsidian reads; import infers each property's type from its value and checks it
 * with the same rules as the properties panel. Nothing is dropped silently: whatever cannot be
 * carried over is returned as an issue for the import report.
 */
import {
  DocPropertyKey,
  DocPropertyValue,
  type DocProperties,
  DocTitle,
  type ImportIssue,
  MAX_DOC_ALIASES,
  MAX_DOC_PROPERTIES,
  type MarkdownMode,
} from "@audit/domain/docs/schema"
import type { EntityId } from "@audit/domain/ids"
import { normalizeTag } from "@audit/domain/tags/schema"
import type { FrontMatterValue } from "@audit/editor/frontmatter"
import { Effect, Schema } from "effect"
import { resolveEntities } from "../references.ts"
import { TAGS_PROPERTY } from "../tags/tags.ts"

/** Keys of audit's own front matter, written only in lossless mode; never doc properties. */
export const AUDIT_KEY_PREFIX = "audit."
/** Lossless: the doc's id, so a vault re-import maps links into the vault to the new docs. */
export const AUDIT_ID_KEY = "audit.id"
/** Lossless: the doc's title when its file name could not hold it as it is. */
export const AUDIT_TITLE_KEY = "audit.title"
/** Lossless: text properties whose value would otherwise read back as a date or a link. */
export const AUDIT_TEXT_KEY = "audit.text"

const ALIAS_KEYS = ["aliases", "alias"] as const
const TAG_KEYS = [TAGS_PROPERTY, "tag"] as const
const RESERVED = new Set<string>([...ALIAS_KEYS, ...TAG_KEYS])

const DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/
/**
 * A link property: `[[Title]]` (any `#anchor` or `|alias` is ignored), optionally followed by the
 * lossless `<!--audit:link:<id>-->`, or the comment alone for a target the exporter could not see.
 */
const LINK =
  /^(?:\[\[([^\]|#]*)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\])?(?:<!--audit:link:([0-9a-fA-F-]{36})-->)?$/

const isLinkText = (value: string) => value.length > 0 && LINK.test(value)

export interface ImportedFrontMatter {
  readonly properties: DocProperties
  readonly aliases: ReadonlyArray<string>
  readonly issues: ReadonlyArray<ImportIssue>
}

const asList = (value: FrontMatterValue | undefined): ReadonlyArray<string> =>
  value === undefined || value === null
    ? []
    : Array.isArray(value)
      ? value.map((item) => String(item))
      : [String(value)]

/**
 * Reads front matter `data` into typed properties and aliases for a doc titled `title`. `tags`
 * (or `tag`) become the `tags` list property; `aliases` (or `alias`) the doc's aliases; `audit.*`
 * keys are audit's own; every other key a property, typed by its value: `true`/`false` a checkbox,
 * a number a number, `YYYY-MM-DD` a date, `[[Title]]` a link (`resolveLink` decides the target),
 * a list a list, other text text. Invalid names and values, empty values, links to nothing the
 * importer can see (kept as text) and what passes the limits come back as `issues` about `path`.
 */
export const importFrontMatter = <R>(
  data: Readonly<Record<string, FrontMatterValue>>,
  options: {
    readonly title: string
    readonly path: string
    readonly resolveLink: (link: {
      readonly title: string
      readonly id: string | null
    }) => Effect.Effect<EntityId | null, never, R>
  },
) =>
  Effect.gen(function* () {
    const issues: ImportIssue[] = []
    const issue = (code: ImportIssue["code"], subject: string) =>
      issues.push({ code, path: options.path, subject })
    const properties: Record<string, DocPropertyValue> = {}
    const keepText = new Set(asList(data[AUDIT_TEXT_KEY]))

    // Tags: Obsidian also writes `tags: a b` or `tags: a, b` as one string.
    const rawTags = TAG_KEYS.flatMap((key) => {
      const value = data[key]
      return typeof value === "string" ? value.split(/[\s,]+/) : asList(value)
    })
      .map((tag) => tag.trim())
      .filter((tag) => tag.length > 0)
    const tags: string[] = []
    for (const raw of rawTags) {
      const path = normalizeTag(raw.replace(/^#/, ""))
      if (path === null) issue("invalid_tag", raw)
      else if (!tags.includes(path)) tags.push(path)
    }
    if (tags.length > 0) properties[TAGS_PROPERTY] = { type: "list", value: tags.slice(0, 50) }
    for (const extra of tags.slice(50)) issue("invalid_tag", extra)

    const aliases: string[] = []
    const seen = new Set<string>([options.title.toLowerCase()])
    for (const raw of ALIAS_KEYS.flatMap((key) => asList(data[key]))) {
      const alias = raw.trim()
      // The title repeated as an alias adds nothing; anything else that cannot be one is noted.
      if (alias.toLowerCase() === options.title.toLowerCase()) continue
      if (!Schema.is(DocTitle)(alias) || seen.has(alias.toLowerCase())) {
        issue("invalid_alias", raw)
        continue
      }
      if (aliases.length >= MAX_DOC_ALIASES) {
        issue("too_many_aliases", alias)
        continue
      }
      seen.add(alias.toLowerCase())
      aliases.push(alias)
    }

    for (const [key, value] of Object.entries(data)) {
      if (RESERVED.has(key) || key.startsWith(AUDIT_KEY_PREFIX)) continue
      if (!Schema.is(DocPropertyKey)(key)) {
        issue("invalid_property", key)
        continue
      }
      if (value === null) {
        issue("empty_property", key)
        continue
      }
      let property: DocPropertyValue | undefined
      if (typeof value === "boolean") property = { type: "checkbox", value }
      else if (typeof value === "number") property = { type: "number", value }
      else if (Array.isArray(value)) {
        property = { type: "list", value: value.map((item) => String(item)) }
      } else if (typeof value === "string") {
        if (keepText.has(key)) property = { type: "text", value }
        else if (DATE.test(value)) property = { type: "date", value }
        else if (isLinkText(value)) {
          const match = LINK.exec(value)!
          const target = yield* options.resolveLink({
            title: (match[1] ?? "").trim(),
            id: match[2]?.toLowerCase() ?? null,
          })
          if (target === null) {
            issue("unresolved_property_link", key)
            property = { type: "text", value: match[1] === undefined ? "" : `[[${match[1]}]]` }
          } else property = { type: "link", value: target }
        } else property = { type: "text", value }
      }
      if (property === undefined || !Schema.is(DocPropertyValue)(property)) {
        issue("invalid_property", key)
        continue
      }
      if (Object.keys(properties).length >= MAX_DOC_PROPERTIES) {
        issue("too_many_properties", key)
        continue
      }
      properties[key] = property
    }
    return { properties, aliases, issues } satisfies ImportedFrontMatter
  })

/**
 * Front matter for a doc's aliases, `tags` property and other typed properties, in that order. A
 * link property is written `[[Title]]` with the target's current title when the exporter can see
 * it; lossless adds `<!--audit:link:<id>-->` (alone for a target they cannot see, which portable
 * leaves out) and lists in `audit.text` the text properties that would read back as a date or a
 * link. `extra` keys (lossless vault keys) go last.
 */
export const exportFrontMatter = (
  doc: { readonly properties: DocProperties; readonly aliases: ReadonlyArray<string> },
  mode: MarkdownMode,
  extra: Readonly<Record<string, FrontMatterValue>> = {},
) =>
  Effect.gen(function* () {
    const linkIds = Object.values(doc.properties).flatMap((property) =>
      property.type === "link" ? [property.value] : [],
    )
    const refs = yield* resolveEntities(linkIds)
    const data: Record<string, FrontMatterValue> = {}
    if (doc.aliases.length > 0) data.aliases = [...doc.aliases]
    const tags = doc.properties[TAGS_PROPERTY]
    if (tags?.type === "list" && tags.value.length > 0) data.tags = [...tags.value]
    const keepText: string[] = []
    for (const [key, property] of Object.entries(doc.properties)) {
      if (key === TAGS_PROPERTY && property.type === "list") continue
      switch (property.type) {
        case "link": {
          const ref = refs[property.value]
          const title = ref !== undefined && !ref.restricted && !ref.deleted ? ref.title : undefined
          const comment = mode === "lossless" ? `<!--audit:link:${property.value}-->` : ""
          if (title === undefined && comment === "") continue
          data[key] = `${title === undefined ? "" : `[[${title}]]`}${comment}`
          break
        }
        case "list":
          data[key] = [...property.value]
          break
        case "text":
          if (DATE.test(property.value) || isLinkText(property.value)) keepText.push(key)
          data[key] = property.value
          break
        default:
          data[key] = property.value
      }
    }
    if (mode === "lossless" && keepText.length > 0) data[AUDIT_TEXT_KEY] = keepText
    return { ...data, ...extra }
  })
