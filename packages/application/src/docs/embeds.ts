/**
 * `![[…]]` embeds: what each embed in a doc shows the caller. Target ids come from doc content,
 * which anyone with edit access can fill with any id, so every target is checked against the
 * caller's visibility here, at read time.
 */
import { CurrentActor } from "@audit/domain/actor"
import type { EmbedContent, EmbedTarget } from "@audit/domain/docs/schema"
import type { DocId, EntityId, FileId } from "@audit/domain/ids"
import { childrenOf } from "@audit/editor/json"
import { sliceSection } from "@audit/editor/section"
import { jsonToText } from "@audit/editor/text"
import { Effect } from "effect"
import { FileReads } from "../files/ports.ts"
import { ReferenceStore } from "../references.ts"
import { DocsReads } from "./ports.ts"

/**
 * The content of each target, in order. A target the caller cannot see, a missing or deleted one
 * and one whose id names no entity all answer `EmbedUnavailable`, so the answer never tells them
 * apart. A doc is cut to the anchored heading's section or block; other entities come back as
 * cards (title and route, and a file's media type).
 */
export const readEmbeds = (targets: ReadonlyArray<EmbedTarget>) =>
  Effect.gen(function* () {
    if (targets.length === 0) return []
    const store = yield* ReferenceStore
    const docs = yield* DocsReads
    const files = yield* FileReads
    const actor = yield* CurrentActor
    const ids = [...new Set(targets.map((target) => target.targetId))]
    const visible = new Set<EntityId>(yield* store.filterVisible(actor, ids))
    const rows = visible.size === 0 ? [] : yield* store.findEntities([...visible])
    const live = new Map(
      rows.filter((row) => row.deletedAt === null && visible.has(row.id)).map((r) => [r.id, r]),
    )
    const routes = new Map(
      (live.size === 0 ? [] : yield* store.findRoutes([...live.keys()])).map((route) => [
        route.id,
        route,
      ]),
    )
    const contents = new Map<EntityId, unknown>()
    return yield* Effect.forEach(targets, (target) =>
      Effect.gen(function* () {
        const { targetId, anchor } = target
        const row = live.get(targetId)
        if (row === undefined) return { _tag: "EmbedUnavailable", targetId, anchor } as const
        if (row.type === "doc") {
          if (!contents.has(targetId)) {
            const found = yield* docs.findDocContent(targetId as DocId)
            contents.set(targetId, found?.content ?? null)
          }
          const section = sliceSection(contents.get(targetId), anchor)
          const first = section === null ? undefined : childrenOf(section)[0]
          const embed: EmbedContent = {
            _tag: "DocEmbed",
            targetId,
            anchor,
            title: row.title,
            projectKey: routes.get(targetId)?.projectKey ?? null,
            heading: anchor !== null && first?.type === "heading" ? jsonToText(first) : null,
            content: section as Record<string, unknown> | null,
          }
          return embed
        }
        const route = routes.get(targetId)
        const key =
          route?.projectKey != null && route.number != null
            ? `${route.projectKey}-${route.number}`
            : undefined
        const mime =
          row.type === "file" ? (yield* files.findDownload(targetId as FileId))?.mime : undefined
        const embed: EmbedContent = {
          _tag: "EntityEmbed",
          targetId,
          anchor,
          type: row.type,
          title: row.title,
          ...(key === undefined ? {} : { key }),
          ...(route?.projectKey == null ? {} : { projectKey: route.projectKey }),
          ...(route?.number == null ? {} : { number: route.number }),
          ...(route?.channelId == null ? {} : { channelId: route.channelId }),
          ...(route?.startsAt == null ? {} : { startsAt: route.startsAt.toISOString() }),
          ...(mime === undefined ? {} : { mime }),
        }
        return embed
      }),
    )
  })
