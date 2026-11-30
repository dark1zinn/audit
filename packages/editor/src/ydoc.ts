/**
 * Conversion between the Yjs document the editor syncs and the stored JSON. The field name is the
 * one the web `Collaboration` extension binds to.
 */
import { TiptapTransformer } from "@hocuspocus/transformer"
import * as Y from "yjs"
import { extensions } from "./extensions.ts"
import { type JsonNode, isJsonNode } from "./json.ts"
import type { LinkNodeType, LinkTarget } from "./links.ts"

export const FIELD = "default"

const transformer = TiptapTransformer.extensions(extensions)

/** The JSON of an empty document: one empty paragraph. */
export const EMPTY_DOC: JsonNode = { type: "doc", content: [{ type: "paragraph" }] }

/** Y.Doc from Tiptap JSON. */
export const jsonToYdoc = (json: JsonNode): Y.Doc => transformer.toYdoc(json, FIELD)

/** The full Yjs state (updates applied to an empty doc) for storage. */
export const ydocToState = (ydoc: Y.Doc): Uint8Array => Y.encodeStateAsUpdate(ydoc)

/** Tiptap JSON from a Y.Doc. */
export const ydocToJson = (ydoc: Y.Doc): JsonNode => {
  const json: unknown = transformer.fromYdoc(ydoc, FIELD)
  return isJsonNode(json) ? json : EMPTY_DOC
}

/** Tiptap JSON from stored Yjs state. Empty or missing state gives the empty document. */
export const stateToJson = (state: Uint8Array | null): JsonNode => {
  if (state === null || state.byteLength === 0) return EMPTY_DOC
  const ydoc = new Y.Doc()
  Y.applyUpdate(ydoc, state)
  return ydocToJson(ydoc)
}

/**
 * Tiptap JSON from stored Yjs state, with the names of the other root types it holds (only the
 * `FIELD` fragment is the document). Throws on a malformed state.
 */
export const readState = (state: Uint8Array): { json: JsonNode; otherRoots: string[] } => {
  if (state.byteLength === 0) return { json: EMPTY_DOC, otherRoots: [] }
  const ydoc = new Y.Doc()
  Y.applyUpdate(ydoc, state)
  const otherRoots = [...ydoc.share.keys()].filter((name) => name !== FIELD)
  return { json: ydocToJson(ydoc), otherRoots }
}

/** A fresh Yjs state from Tiptap JSON, for a new doc. Existing docs change through `replaceContent`. */
export const jsonToState = (json: JsonNode): Uint8Array => ydocToState(jsonToYdoc(json))

/**
 * The state `current` becomes when its document is replaced by `json`: the same Yjs history with
 * the fragment's content swapped. A client holding an older copy of the doc then merges the
 * replacement instead of keeping its own copy of the text beside it. Without a current state, a
 * fresh one.
 */
export const replaceContent = (current: Uint8Array | null, json: JsonNode): Uint8Array => {
  if (current === null || current.byteLength === 0) return jsonToState(json)
  const ydoc = new Y.Doc()
  Y.applyUpdate(ydoc, current)
  const target = ydoc.getXmlFragment(FIELD)
  const nodes = jsonToYdoc(json)
    .getXmlFragment(FIELD)
    .toArray()
    .flatMap((node) => (node instanceof Y.XmlHook ? [] : [node.clone()]))
  ydoc.transact(() => {
    target.delete(0, target.length)
    target.insert(0, nodes)
  })
  return ydocToState(ydoc)
}

/** A change to the target of each `wikilink` and `embed` node, as `mapLinks` takes it. */
export type LinkChange = (target: LinkTarget, kind: LinkNodeType) => LinkTarget

const attributeOf = (element: Y.XmlElement, name: string): string | null => {
  const value: unknown = element.getAttribute(name)
  return typeof value === "string" && value.length > 0 ? value : null
}

/**
 * Applies `change` to every wikilink and embed in the Y.Doc, as attribute updates on the link
 * nodes only, so concurrent edits elsewhere in the doc merge. Returns whether anything changed.
 */
export const updateLinks = (ydoc: Y.Doc, change: LinkChange): boolean => {
  let changed = false
  const visit = (node: Y.XmlElement | Y.XmlFragment) => {
    for (const child of node.toArray()) {
      if (!(child instanceof Y.XmlElement)) continue
      const kind = child.nodeName
      if (kind !== "wikilink" && kind !== "embed") {
        visit(child)
        continue
      }
      const before: LinkTarget = {
        targetType: attributeOf(child, "targetType") ?? "doc",
        targetId: attributeOf(child, "targetId"),
        anchor: attributeOf(child, "anchor"),
        title: attributeOf(child, "title") ?? "",
      }
      const after = change(before, kind)
      for (const name of ["targetType", "targetId", "anchor", "title"] as const) {
        if (after[name] === before[name]) continue
        changed = true
        const value = after[name]
        if (value === null) child.removeAttribute(name)
        else child.setAttribute(name, value)
      }
    }
  }
  ydoc.transact(() => visit(ydoc.getXmlFragment(FIELD)))
  return changed
}

/** `updateLinks` on stored state: the new state, or `null` when no link changed. */
export const updateLinksInState = (state: Uint8Array, change: LinkChange): Uint8Array | null => {
  const ydoc = new Y.Doc()
  Y.applyUpdate(ydoc, state)
  return updateLinks(ydoc, change) ? ydocToState(ydoc) : null
}
