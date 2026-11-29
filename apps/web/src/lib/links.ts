/**
 * Where a link in rich text goes, and how to follow it. Shared by the editors' `link` mark and the
 * read-only renderer so every surface treats a link the same way:
 *
 * - app routes (`/p/ENG/t/3`, or a full URL on this origin) navigate inside the SPA;
 * - server resources on this origin (`/files/…`, `/api/…`) and other sites open in a new tab
 *   without access to this window (`noopener noreferrer`);
 * - in-page anchors (`#section`) scroll as usual;
 * - anything the server sanitiser would refuse (`javascript:`, `//host`) is not a link at all.
 */

/** Same rule as the server sanitiser (`packages/editor/src/sanitize.ts`). */
const SCHEME = /^[a-z][a-z0-9+.-]*:/i
const LINK_SCHEME = /^(https?|mailto|tel):/i
const HOST_RELATIVE = /^[/\\]{2}/
const MAX_HREF = 2_048

/** Paths the server answers itself; the SPA has no route for them. */
const SERVER_PATH = /^\/(?:api|files|ical|rpc|collab|healthz|readyz)(?:[/?#]|$)/

/** Whether `href` is a destination the server keeps on a link mark. */
export const isSafeHref = (href: string): boolean => {
  if (href.length > MAX_HREF) return false
  const effective = [...href].filter((char) => char.charCodeAt(0) > 0x20).join("")
  if (effective === "") return false
  return SCHEME.test(effective) ? LINK_SCHEME.test(effective) : !HOST_RELATIVE.test(effective)
}

export type LinkTarget =
  /** A route of this app: `path` includes the search and hash. */
  | { readonly kind: "app"; readonly path: string }
  /** Another site or a server resource on this origin, opened in a new tab; `mailto:`/`tel:` hand off to the system instead. */
  | { readonly kind: "external"; readonly href: string; readonly newTab: boolean }
  /** `#fragment` on the current page. */
  | { readonly kind: "anchor"; readonly href: string }

/** Classifies `href` relative to `base` (the current page); `null` when it is not a safe link. */
export const linkTarget = (
  href: string,
  base: string = window.location.href,
): LinkTarget | null => {
  if (!isSafeHref(href)) return null
  if (href.startsWith("#")) return { kind: "anchor", href }
  let url: URL
  try {
    url = new URL(href, base)
  } catch {
    return null
  }
  const path = `${url.pathname}${url.search}${url.hash}`
  if (url.origin === new URL(base).origin && !SERVER_PATH.test(url.pathname)) {
    return { kind: "app", path }
  }
  return { kind: "external", href: url.href, newTab: /^https?:$/.test(url.protocol) }
}

/** Opens a link target. `navigate` moves the SPA to an app path; `newTab` forces a new tab. */
export const followLink = (
  target: LinkTarget,
  navigate: (path: string) => void,
  options: { readonly newTab?: boolean } = {},
): void => {
  switch (target.kind) {
    case "app":
      if (options.newTab === true) window.open(target.path, "_blank", "noopener")
      else navigate(target.path)
      return
    case "external":
      if (target.newTab) window.open(target.href, "_blank", "noopener,noreferrer")
      else window.location.assign(target.href)
      return
    case "anchor":
      window.location.hash = target.href
      return
  }
}
