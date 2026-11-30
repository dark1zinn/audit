import { describe, expect, test } from "bun:test"
import { lazyLibraryFiles, type BuiltChunk, type BuiltFile } from "./precache.ts"

const chunk = (
  fileName: string,
  facadeModuleId: string | null,
  options: Partial<Omit<BuiltChunk, "type" | "fileName" | "facadeModuleId">> = {},
): BuiltChunk => ({
  type: "chunk",
  fileName,
  facadeModuleId,
  isEntry: false,
  isDynamicEntry: false,
  imports: [],
  dynamicImports: [],
  ...options,
})
const css = (importedCss: string[], importedAssets: string[] = []) => ({
  viteMetadata: { importedCss: new Set(importedCss), importedAssets: new Set(importedAssets) },
})
const lib = (name: string) => `/repo/node_modules/.bun/${name}/node_modules/${name}/index.js`

const files: BuiltFile[] = [
  chunk("assets/index.js", "/repo/apps/web/src/main.tsx", {
    isEntry: true,
    imports: ["assets/react.js"],
    dynamicImports: ["assets/docs-page.js"],
    ...css(["assets/index.css"], ["assets/inter.woff2"]),
  }),
  chunk("assets/react.js", lib("react")),
  // An app route loaded on demand: precached, with its own static imports.
  chunk("assets/docs-page.js", "/repo/apps/web/src/routes/docs.tsx", {
    isDynamicEntry: true,
    imports: ["assets/react.js", "assets/shared-vendor.js"],
    dynamicImports: ["assets/katex.js", "assets/katex-css.js", "assets/mermaid.js"],
  }),
  chunk("assets/shared-vendor.js", lib("dayjs")),
  // On-demand libraries: not precached, nor what only they import.
  chunk("assets/katex.js", lib("katex"), { isDynamicEntry: true }),
  chunk("assets/katex-css.js", lib("katex"), {
    isDynamicEntry: true,
    ...css(["assets/katex.css"], ["assets/KaTeX_Main.woff2"]),
  }),
  chunk("assets/mermaid.js", lib("mermaid"), {
    isDynamicEntry: true,
    imports: ["assets/shared-vendor.js", "assets/d3.js"],
    dynamicImports: ["assets/flowDiagram.js"],
  }),
  chunk("assets/d3.js", lib("d3")),
  chunk("assets/flowDiagram.js", lib("mermaid"), { isDynamicEntry: true }),
  { type: "asset", fileName: "assets/index.css" },
  { type: "asset", fileName: "assets/inter.woff2" },
  { type: "asset", fileName: "assets/katex.css" },
  { type: "asset", fileName: "assets/KaTeX_Main.woff2" },
]

describe("service worker precache", () => {
  test("leaves out on-demand libraries and what only they use; keeps the app and its routes", () => {
    const lazy = lazyLibraryFiles(Object.fromEntries(files.map((file) => [file.fileName, file])))
    expect([...lazy].toSorted()).toEqual([
      "assets/KaTeX_Main.woff2",
      "assets/d3.js",
      "assets/flowDiagram.js",
      "assets/katex-css.js",
      "assets/katex.css",
      "assets/katex.js",
      "assets/mermaid.js",
    ])
  })
})
