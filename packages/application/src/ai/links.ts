/**
 * Wikilinks the assistant writes. The model writes the Markdown dialect: `[[Title]]`,
 * `[[Title#Heading]]`, `[[ENG-142]]`, `[[@name]]` and `[[~channel]]` resolve by name among what the
 * person the assistant acts for can see, so every link it writes points at a real entity or stays
 * unresolved. Ids the model wrote itself (lossless comments) are untrusted: only the ones that
 * person can see are kept, exactly as for pasted or imported Markdown.
 */
import { CurrentActor } from "@audit/domain/actor"
import { WORKSPACE_SPACE_ID } from "@audit/domain/docs/schema"
import type { EntityId } from "@audit/domain/ids"
import type { JsonNode } from "@audit/editor/json"
import { jsonToMarkdown, markdownToJson } from "@audit/editor/markdown"
import { extractLinks, mapLinks } from "@audit/editor/links"
import type { RichDocKind } from "@audit/editor/sanitize"
import { Effect } from "effect"
import { type Placement, resolveLinkTitles, vetLinkTargets } from "../docs/links.ts"
import { markdownDoc } from "../rich-text.ts"
import { AiReads, type NamedTarget, type NamedTargetType } from "./ports.ts"

const NAMED_TYPES: Readonly<Record<string, true>> = { task: true, user: true, channel: true }

const nameKey = (type: string, name: string) => `${type}\u0000${name.toLowerCase()}`

/**
 * Points unresolved task, person and channel links at the one visible entity they name. A name
 * that matches several (two people called Ana) leaves the link unresolved.
 */
const resolveNamedLinks = (json: JsonNode) =>
  Effect.gen(function* () {
    const wanted = extractLinks(json).filter(
      (link) =>
        link.targetId === null && NAMED_TYPES[link.targetType] === true && link.title !== "",
    )
    if (wanted.length === 0) return json
    const reads = yield* AiReads
    const found = yield* reads.listNamedTargets(
      yield* CurrentActor,
      wanted.map((link) => ({ type: link.targetType as NamedTargetType, name: link.title })),
    )
    const byName = new Map<string, NamedTarget | null>()
    for (const target of found) {
      const key = nameKey(target.type, target.name)
      const seen = byName.get(key)
      byName.set(key, seen === undefined || seen?.id === target.id ? target : null)
    }
    return mapLinks(json, (target) => {
      if (target.targetId !== null || NAMED_TYPES[target.targetType] !== true) return target
      const hit = byName.get(nameKey(target.targetType, target.title))
      return hit == null ? target : { ...target, targetId: hit.id, title: hit.title }
    })
  })

/**
 * Links in `json` as the assistant may write them: carried ids the acting person cannot see are
 * dropped (the link stays, unresolved), then unresolved links resolve by title among what they can
 * see. Docs resolve like an import from `placement` (folder, then project, then workspace).
 */
export const resolveWrittenLinks = (json: JsonNode, placement: Placement) =>
  Effect.gen(function* () {
    const vetted = yield* vetLinkTargets(null, json)
    return yield* resolveNamedLinks(yield* resolveLinkTitles(vetted, placement))
  })

/** Assistant-written Markdown as clean rich text with its links resolved. */
export const writtenMarkdown = (
  markdown: string,
  field: string,
  kind: RichDocKind,
  placement: Placement,
) =>
  Effect.gen(function* () {
    const parsed = yield* markdownDoc(markdown, field, kind)
    return yield* resolveWrittenLinks(parsed, placement)
  })

/** Replies are not filed anywhere: their doc links resolve from the workspace space. */
const REPLY_PLACEMENT: Placement = { parentId: WORKSPACE_SPACE_ID as EntityId, projectId: null }

/**
 * An assistant reply with its wikilinks resolved for the person it answers. When a link resolved,
 * the reply is stored as lossless Markdown, whose link comments carry the targets, so it renders
 * as live links; otherwise the text stays exactly as the model wrote it.
 */
export const writtenReply = (text: string) =>
  Effect.gen(function* () {
    const parsed = markdownToJson(text)
    const resolved = yield* resolveWrittenLinks(parsed, REPLY_PLACEMENT)
    return resolved === parsed ? text : jsonToMarkdown(resolved, { mode: "lossless" })
  })
