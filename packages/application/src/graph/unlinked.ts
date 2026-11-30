/**
 * Unlinked mentions: other docs that name a doc (its title or an alias) in plain text without
 * linking it, and the command that turns one into a `[[wikilink]]`.
 *
 * Candidates come from full-text search over the docs the caller can see; each is confirmed in its
 * stored content with the same matcher the link command uses, so every listed hit can be linked.
 */
import { CurrentActor } from "@audit/domain/actor"
import { Conflict, NotFound } from "@audit/domain/errors"
import { LinkMentionInput, type UnlinkedMention } from "@audit/domain/graph/schema"
import { DocNode } from "@audit/domain/docs/schema"
import { DocId, type EntityId } from "@audit/domain/ids"
import { isJsonNode } from "@audit/editor/json"
import { findUnlinked, linkFirstUnlinked } from "@audit/editor/unlinked"
import { Effect, Schema } from "effect"
import { Authz } from "../authz.ts"
import * as Command from "../command.ts"
import { currentUser } from "../current-user.ts"
import { replaceDocState } from "../docs/content.ts"
import { DocsReads } from "../docs/ports.ts"
import { loadDoc, toNode } from "../docs/read.ts"
import { assertWritable } from "../projects/read.ts"
import { GraphReads } from "./ports.ts"

/** Names shorter than this match too much ordinary text to be worth suggesting. */
const MIN_NAME_LENGTH = 3
const CANDIDATE_LIMIT = 50
const RESULT_LIMIT = 30
const OCCURRENCE_LIMIT = 20

/** The doc's title and aliases, without duplicates or names too short to suggest. */
const namesOf = (docId: DocId) =>
  Effect.gen(function* () {
    const reads = yield* GraphReads
    const names = yield* reads.findDocNames(docId)
    if (names === undefined) return yield* new NotFound({ entity: "doc", id: docId })
    const seen = new Set<string>()
    const phrases: string[] = []
    for (const name of [names.title, ...names.aliases]) {
      const phrase = name.trim()
      const key = phrase.toLocaleLowerCase()
      if (phrase.length < MIN_NAME_LENGTH || seen.has(key)) continue
      seen.add(key)
      phrases.push(phrase)
    }
    return { title: names.title, phrases }
  })

/** A doc the caller can see; any other id answers `NotFound`, whether it exists or not. */
const requireVisibleDoc = (docId: DocId) =>
  Effect.gen(function* () {
    const reads = yield* GraphReads
    const [row] = yield* reads.listEntities(yield* CurrentActor, [docId as EntityId])
    if (row === undefined || row.type !== "doc") {
      return yield* new NotFound({ entity: "doc", id: docId })
    }
  })

/**
 * Docs the caller can see that name `docId` in plain text and do not already link it, best match
 * first, with the first occurrence's text and snippet. `canLink` tells whether the caller may edit
 * the source.
 */
export const unlinkedMentions = (docId: DocId) =>
  Effect.gen(function* () {
    yield* requireVisibleDoc(docId)
    const { phrases } = yield* namesOf(docId)
    if (phrases.length === 0) return [] as ReadonlyArray<UnlinkedMention>
    const reads = yield* GraphReads
    const authz = yield* Authz
    const candidates = yield* reads.listMentionCandidates(
      yield* CurrentActor,
      docId,
      phrases,
      CANDIDATE_LIMIT,
    )
    const out: UnlinkedMention[] = []
    for (const candidate of candidates) {
      if (out.length >= RESULT_LIMIT) break
      if (!isJsonNode(candidate.content)) continue
      const found = findUnlinked(candidate.content, phrases, OCCURRENCE_LIMIT)
      const [first] = found
      if (first === undefined) continue
      out.push({
        sourceId: candidate.id,
        sourceTitle: candidate.title,
        projectKey: candidate.projectKey,
        text: first.text,
        snippet: first.snippet,
        count: found.length,
        canLink: yield* authz.can("doc.update", candidate.id),
      })
    }
    return out
  }).pipe(Effect.withSpan("graph.unlinkedMentions"))

/**
 * Turns the first unlinked mention of `docId` in `sourceId` into a wikilink to it. The source is
 * edited through `replaceDocState`, like every server-side content change: one version, one
 * `doc.mention_linked` trail row on the source naming the target, live sessions updated. Answers
 * `Conflict` when the source no longer holds an unlinked mention.
 */
export const linkUnlinkedMention = Command.make("doc.mention.link", {
  input: Schema.Struct({ docId: DocId, ...LinkMentionInput.fields }),
  output: DocNode,
  authorize: (input) =>
    Effect.gen(function* () {
      const authz = yield* Authz
      yield* authz.requireOn("doc.read", input.docId)
      yield* authz.requireOn("doc.update", input.sourceId)
    }),
  run: (input) =>
    Effect.gen(function* () {
      const userId = yield* currentUser("doc.mention.link")
      const source = yield* loadDoc(input.sourceId)
      if (source.projectId !== null) yield* assertWritable(source.projectId)
      if (input.sourceId === input.docId) {
        return yield* new Conflict({ message: "A doc cannot link itself" })
      }
      const { title, phrases } = yield* namesOf(input.docId)
      const docs = yield* DocsReads
      const stored = yield* docs.findDocContent(input.sourceId)
      const content = stored === undefined ? null : stored.content
      const linked =
        isJsonNode(content) && phrases.length > 0
          ? linkFirstUnlinked(content, phrases, { targetId: input.docId, title })
          : null
      if (linked === null) {
        return yield* new Conflict({ message: "The document no longer mentions this doc" })
      }
      yield* replaceDocState(input.sourceId, linked, userId, {
        action: "doc.mention_linked",
        details: { targetId: input.docId },
        versionKind: "auto",
      })
      return toNode(yield* loadDoc(input.sourceId))
    }),
})
