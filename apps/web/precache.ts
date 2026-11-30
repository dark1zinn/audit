/**
 * Which build files the service worker precaches. Everything the app itself loads (the shell and
 * every route, so the app keeps working offline) is precached; libraries the app only imports on
 * demand by package name (`import("katex")`, `import("mermaid")`, `import("dompurify")`), with
 * the chunks and fonts only they use, are not: they are fetched on first use and then kept by the
 * worker's runtime cache (`src/sw.ts`), instead of every visitor downloading megabytes up front.
 */

/** The parts of a Rollup/Rolldown output file this needs. */
export interface BuiltChunk {
  readonly type: "chunk"
  readonly fileName: string
  readonly isEntry: boolean
  readonly isDynamicEntry: boolean
  readonly facadeModuleId: string | null
  readonly imports: ReadonlyArray<string>
  readonly dynamicImports: ReadonlyArray<string>
  readonly viteMetadata?: {
    readonly importedCss: ReadonlySet<string>
    readonly importedAssets: ReadonlySet<string>
  }
}
export interface BuiltAsset {
  readonly type: "asset"
  readonly fileName: string
}
export type BuiltFile = BuiltChunk | BuiltAsset

const isLibrary = (moduleId: string | null) => moduleId?.includes("/node_modules/") === true

/** The JS chunks, CSS and assets only reachable through an on-demand library import. */
export const lazyLibraryFiles = (bundle: Readonly<Record<string, BuiltFile>>): Set<string> => {
  const chunks = Object.values(bundle).filter((file): file is BuiltChunk => file.type === "chunk")
  const byName = new Map(chunks.map((chunk) => [chunk.fileName, chunk]))

  // What the app reaches: entries and its own lazy routes and components, with everything they
  // import statically, and app code they load on demand. A library's dynamic entry is not followed.
  const kept = new Set<string>()
  const visit = (chunk: BuiltChunk) => {
    if (kept.has(chunk.fileName)) return
    kept.add(chunk.fileName)
    for (const name of chunk.imports) {
      const next = byName.get(name)
      if (next !== undefined) visit(next)
    }
    for (const name of chunk.dynamicImports) {
      const next = byName.get(name)
      if (next !== undefined && !isLibrary(next.facadeModuleId)) visit(next)
    }
  }
  for (const chunk of chunks) {
    if (chunk.isEntry || (chunk.isDynamicEntry && !isLibrary(chunk.facadeModuleId))) visit(chunk)
  }

  const keptAssets = new Set<string>()
  for (const chunk of chunks) {
    if (!kept.has(chunk.fileName)) continue
    for (const name of chunk.viteMetadata?.importedCss ?? []) keptAssets.add(name)
    for (const name of chunk.viteMetadata?.importedAssets ?? []) keptAssets.add(name)
  }
  const lazy = new Set<string>()
  for (const chunk of chunks) {
    if (kept.has(chunk.fileName)) continue
    lazy.add(chunk.fileName)
    for (const name of chunk.viteMetadata?.importedCss ?? []) {
      if (!keptAssets.has(name)) lazy.add(name)
    }
    for (const name of chunk.viteMetadata?.importedAssets ?? []) {
      if (!keptAssets.has(name)) lazy.add(name)
    }
  }
  return lazy
}
