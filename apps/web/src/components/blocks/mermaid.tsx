import { useEffect, useState } from "react"
import type DOMPurify from "dompurify"
import type { Config as PurifyConfig } from "dompurify"
import type mermaidApi from "mermaid"
import type { MermaidConfig } from "mermaid"
import { useLingui } from "@lingui/react/macro"
import { useTheme } from "@audit/ui/theme.tsx"

type Mermaid = typeof mermaidApi
type Purifier = typeof DOMPurify

/**
 * Mermaid settings for every diagram. `strict` encodes tags in labels and turns off click
 * handlers; labels are SVG text, never HTML (`htmlLabels: false`). Directives inside a diagram
 * (`%%{init: …}%%`) may not change anything in `secure`, so a diagram cannot switch any of this
 * back on or inject CSS. Size limits keep a hostile diagram from hanging the tab.
 */
export const MERMAID_CONFIG = {
  startOnLoad: false,
  securityLevel: "strict",
  htmlLabels: false,
  flowchart: { htmlLabels: false },
  maxTextSize: 50_000,
  maxEdges: 500,
  suppressErrorRendering: true,
  secure: [
    "secure",
    "securityLevel",
    "startOnLoad",
    "maxTextSize",
    "maxEdges",
    "suppressErrorRendering",
    "htmlLabels",
    "flowchart",
    "dompurifyConfig",
    "themeCSS",
    "themeVariables",
    "fontFamily",
    "altFontFamily",
  ],
} as const satisfies MermaidConfig

/** DOMPurify's pass: SVG elements only, no HTML islands, links or external images. */
const SVG_PURIFY = {
  USE_PROFILES: { svg: true, svgFilters: true },
  FORBID_TAGS: ["foreignObject", "a", "image", "use", "script"],
  FORBID_ATTR: ["href", "xlink:href"],
  RETURN_DOM_FRAGMENT: true,
} as const satisfies PurifyConfig

const SVG_NAMESPACE = "http://www.w3.org/2000/svg"
/** Never kept, even if a parser files them under the SVG namespace. */
const DROPPED = new Set([
  "script",
  "foreignobject",
  "a",
  "image",
  "use",
  "img",
  "iframe",
  "object",
  "embed",
  "video",
  "audio",
  "link",
  "meta",
  "base",
  "form",
])

/** CSS without `@import` and without `url()`s other than in-document references (`url(#id)`). */
export const localCss = (css: string): string =>
  css
    .replace(/@import[^;]*;?/gi, "")
    .replace(/url\(\s*(?!['"]?#)[^)]*\)/gi, "none")
    .replace(/expression\s*\(/gi, "(")

/**
 * The last word on the SVG, after DOMPurify: anything that is not an SVG element, or is a script,
 * HTML island, link or external resource, goes; so do event handlers, `href`s and `javascript:`
 * values; stylesheets and `style` attributes keep only in-document references. It walks a static
 * list of elements, so it does not depend on how the DOM iterates while nodes are removed.
 */
export const hardenSvg = (fragment: DocumentFragment): string => {
  // `querySelectorAll` is a static list; `attributes` is live, so it is copied before removals.
  for (const element of fragment.querySelectorAll("*")) {
    if (!fragment.contains(element)) continue
    if (element.namespaceURI !== SVG_NAMESPACE || DROPPED.has(element.localName.toLowerCase())) {
      element.remove()
      continue
    }
    for (const { name, value } of Array.from(element.attributes)) {
      const lower = name.toLowerCase()
      if (lower.startsWith("on") || lower === "href" || lower.endsWith(":href")) {
        element.removeAttribute(name)
      } else if (/javascript:/i.test(value)) element.removeAttribute(name)
      else if (lower === "style") element.setAttribute(name, localCss(value))
    }
    if (element.localName === "style") element.textContent = localCss(element.textContent ?? "")
  }
  const holder = document.createElement("div")
  holder.append(fragment)
  return holder.innerHTML
}

interface Renderer {
  readonly mermaid: Mermaid
  readonly purifier: Purifier
}

let loading: Promise<Renderer> | null = null

/**
 * Mermaid and DOMPurify, fetched on the first diagram and kept for the session. They stay out of
 * the app shell (`check:bundle` guards it). A failed fetch is retried by the next diagram.
 */
export const loadMermaid = (): Promise<Renderer> => {
  loading ??= Promise.all([import("mermaid"), import("dompurify")]).then(
    ([mermaid, purify]) => ({ mermaid: mermaid.default, purifier: purify.default }),
    (error: unknown) => {
      loading = null
      throw error
    },
  )
  return loading
}

export type DiagramResult = { readonly svg: string } | { readonly error: string }

/** Sanitised SVG by theme and source, so a diagram shown again does not render again. */
const rendered = new Map<string, DiagramResult>()
const CACHE_SIZE = 50

let sequence = 0

/** Renders a diagram to sanitised SVG, or the parse error's message. Never throws. */
export const renderDiagram = async (source: string, dark: boolean): Promise<DiagramResult> => {
  const key = `${dark ? "dark" : "light"}\n${source}`
  const cached = rendered.get(key)
  if (cached !== undefined) return cached
  let result: DiagramResult
  try {
    const { mermaid, purifier } = await loadMermaid()
    mermaid.initialize({ ...MERMAID_CONFIG, theme: dark ? "dark" : "default" })
    sequence += 1
    const { svg } = await mermaid.render(`mermaid-diagram-${sequence}`, source)
    result = { svg: hardenSvg(purifier.sanitize(svg, SVG_PURIFY)) }
  } catch (error) {
    result = { error: error instanceof Error ? error.message : String(error) }
  }
  if (rendered.size >= CACHE_SIZE) rendered.delete(rendered.keys().next().value ?? "")
  rendered.set(key, result)
  return result
}

/** Whether the app is in dark mode (the theme toggles `.dark` on the root element). */
export const isDark = () => document.documentElement.classList.contains("dark")

/**
 * A diagram from Mermaid source. The source shows as code until the diagram is ready and, with
 * the error, when it does not parse, so a broken diagram never breaks the document.
 */
export function MermaidDiagram({ source }: { readonly source: string }) {
  const { t } = useLingui()
  const dark = useTheme().resolvedTheme === "dark"
  const [result, setResult] = useState<DiagramResult | null>(null)
  useEffect(() => {
    let live = true
    void renderDiagram(source, dark).then((next) => live && setResult(next))
    return () => {
      live = false
    }
  }, [source, dark])
  if (result === null || "error" in result) {
    return (
      <div className="mermaid-diagram" data-mermaid-error={result === null ? undefined : ""}>
        <pre>
          <code className="language-mermaid">{source}</code>
        </pre>
        {result === null ? null : (
          <p className="mermaid-error-message">
            {t`This diagram could not be drawn: ${result.error}`}
          </p>
        )}
      </div>
    )
  }
  return (
    <div
      className="mermaid-diagram"
      // oxlint-disable-next-line react/no-danger -- Mermaid "strict" output, sanitised above.
      dangerouslySetInnerHTML={{ __html: result.svg }}
    />
  )
}
