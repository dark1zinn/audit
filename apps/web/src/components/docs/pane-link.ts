import type { DocId } from "@audit/domain/ids"
import { docLocation } from "../../lib/entity-links.ts"

/**
 * The doc a click on `target` links to, when the click landed in a link to a doc of the same space
 * or project (`projectKey`) on this origin (`base` is the page URL). `null` for anything else:
 * other links keep their default, and a split shows docs of one scope only.
 */
export const paneLinkTarget = (
  target: EventTarget | null,
  base: string,
  projectKey: string | null,
): DocId | null => {
  if (!(target instanceof Element)) return null
  const anchor = target.closest("a[href]")
  if (anchor === null) return null
  const url = new URL(anchor.getAttribute("href") ?? "", base)
  if (url.origin !== new URL(base).origin) return null
  const location = docLocation(url.pathname)
  return location.projectKey === projectKey ? location.docId : null
}
