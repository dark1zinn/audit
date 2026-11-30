import { useLingui } from "@lingui/react/macro"
import { Link } from "@tanstack/react-router"

/**
 * A `#area/sub` tag: a chip that opens the tag view, listing every doc and task carrying it. The
 * path is the content's own text, so it shows no more than the reader already has.
 */
export function TagChip({ path }: { readonly path: string }) {
  const { t } = useLingui()
  return (
    <Link
      to="/tags"
      search={{ tag: path }}
      data-tag=""
      data-path={path}
      aria-label={t`Tag ${path}`}
      className="rounded-full bg-primary/10 px-1.5 text-link no-underline hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
    >
      #{path}
    </Link>
  )
}
