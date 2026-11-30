/**
 * Heading and block anchors of wikilinks (`goals1`, `^b1c2d3`) on the page: the block id they name
 * and scrolling to the block, which the editor and the read-only renderer mark with `data-id`.
 */

/** The block id an anchor names: a heading id as it is, a block anchor without its `^`. */
export const anchorBlockId = (anchor: string) => (anchor.startsWith("^") ? anchor.slice(1) : anchor)

/** Scrolls the block `anchor` names inside `root` into view. False when it is not there (yet). */
export const scrollToAnchor = (root: ParentNode, anchor: string): boolean => {
  const id = anchorBlockId(anchor)
  const target = [...root.querySelectorAll("[data-id]")].find(
    (element) => element.getAttribute("data-id") === id,
  )
  if (target === undefined) return false
  target.scrollIntoView({ block: "start", behavior: "smooth" })
  return true
}
