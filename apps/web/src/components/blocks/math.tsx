import { useEffect, useMemo, useState } from "react"
import type katex from "katex"
import type { KatexOptions } from "katex"

type Katex = typeof katex

/**
 * KaTeX settings for every formula. `trust: false` refuses `\href`, `\url`, `\includegraphics` and
 * the `\html*` commands, so a formula cannot add links, images or attributes; `maxSize` caps
 * user-set sizes (in em) and `maxExpand` stops runaway macros, so a hostile formula cannot hang the
 * tab or cover the page.
 */
export const KATEX_OPTIONS = {
  throwOnError: true,
  trust: false,
  maxSize: 20,
  maxExpand: 500,
  strict: "ignore",
  output: "htmlAndMathml",
} as const satisfies KatexOptions

let loaded: Katex | null = null
let loading: Promise<Katex> | null = null

/**
 * KaTeX and its stylesheet, fetched on the first formula and kept for the session. They stay out
 * of the app shell (`check:bundle` guards it). A failed fetch is retried by the next formula.
 */
export const loadKatex = (): Promise<Katex> => {
  loading ??= Promise.all([import("katex"), import("katex/dist/katex.min.css")]).then(
    ([module]) => {
      loaded = module.default
      return loaded
    },
    (error: unknown) => {
      loading = null
      throw error
    },
  )
  return loading
}

/**
 * Forgets the loaded KaTeX so the next formula starts from a cold loader. Test files share one
 * module registry, so a test of the loading state cannot rely on running first.
 */
export const resetKatexLoader = (): void => {
  loaded = null
  loading = null
}

/** KaTeX once it has loaded; `null` until then. Starts the load on first use. */
const useKatex = (): Katex | null => {
  const [katex, setKatex] = useState(loaded)
  useEffect(() => {
    if (katex !== null) return
    let live = true
    loadKatex().then(
      (module) => live && setKatex(module),
      () => undefined,
    )
    return () => {
      live = false
    }
  }, [katex])
  return katex
}

export type MathResult = { readonly html: string } | { readonly error: string }

/** Renders TeX to KaTeX's markup, or the parse error's message. Never throws. */
export const renderMath = (katex: Katex, latex: string, display: boolean): MathResult => {
  try {
    return { html: katex.renderToString(latex, { ...KATEX_OPTIONS, displayMode: display }) }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * A rendered formula. The TeX source shows until KaTeX loads; a formula that does not parse shows
 * its source and the error in place, so one bad formula never breaks the rest of the document.
 * The markup is KaTeX's own output with `trust: false`: it escapes every character of the source.
 */
export function MathTex({ latex, display }: { readonly latex: string; readonly display: boolean }) {
  const katex = useKatex()
  const result = useMemo(
    () => (katex === null ? null : renderMath(katex, latex, display)),
    [katex, latex, display],
  )
  const Tag = display ? "div" : "span"
  const kind = display ? "math-block" : "math-inline"
  if (result === null) return <Tag className={`${kind} math-source`}>{latex}</Tag>
  if ("error" in result) {
    // Inline errors keep the line's flow: the message is the tooltip. Display math shows it below.
    return (
      <Tag className={`${kind} math-source`} data-math-error="" title={result.error}>
        {display ? <code>{latex}</code> : latex}
        {display ? <span className="math-error-message">{result.error}</span> : null}
      </Tag>
    )
  }
  // oxlint-disable-next-line react/no-danger -- KaTeX output with `trust: false`, see above.
  return <Tag className={kind} dangerouslySetInnerHTML={{ __html: result.html }} />
}
