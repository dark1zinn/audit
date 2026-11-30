import { describe, expect, test } from "bun:test"
import { mkdtemp, mkdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gzipSync } from "node:zlib"
import { lazyLibrariesInShell, measureShell, shellAssets } from "./check-bundle.ts"

const html = `<!doctype html><html><head>
<script src="/theme-init.js"></script>
<script type="module" crossorigin src="/assets/index-a.js"></script>
<link rel="modulepreload" crossorigin href="/assets/vendor-b.js">
<link rel="modulepreload" crossorigin href="/assets/vendor-b.js">
<link rel="stylesheet" crossorigin href="/assets/index-c.css">
<link rel="icon" href="/favicon.svg">
<link rel="manifest" href="/manifest.webmanifest">
<script src="https://cdn.example.com/x.js"></script>
<script src="//cdn.example.com/y.js"></script>
</head></html>`

describe("app shell budget", () => {
  test("the shell is the scripts, module preloads and stylesheets index.html loads up front", () => {
    expect(shellAssets(html)).toEqual([
      "/theme-init.js",
      "/assets/index-a.js",
      "/assets/vendor-b.js",
      "/assets/index-c.css",
    ])
  })

  test("each shell file counts at its gzipped size, the HTML included", async () => {
    const dist = await mkdtemp(join(tmpdir(), "audit-bundle-"))
    try {
      await mkdir(join(dist, "assets"))
      const files: Record<string, string> = {
        "index.html": html,
        "theme-init.js": "document.documentElement.dataset.theme = 'light'",
        "assets/index-a.js": "console.log('entry')".repeat(50),
        "assets/vendor-b.js": "export const vendor = 1",
        "assets/index-c.css": "body { color: red }",
        "assets/lazy-route.js": "never in the shell".repeat(1000),
      }
      for (const [path, content] of Object.entries(files))
        await Bun.write(join(dist, path), content)
      const measured = await measureShell(dist)
      expect(measured.map((asset) => asset.path)).toEqual([
        "/index.html",
        "/theme-init.js",
        "/assets/index-a.js",
        "/assets/vendor-b.js",
        "/assets/index-c.css",
      ])
      const entry = measured.find((asset) => asset.path === "/assets/index-a.js")
      expect(entry?.gzipBytes).toBe(
        gzipSync(files["assets/index-a.js"] ?? "", { level: 9 }).byteLength,
      )
    } finally {
      await rm(dist, { recursive: true, force: true })
    }
  })

  test("a reference to a file the build did not write fails the check", async () => {
    const dist = await mkdtemp(join(tmpdir(), "audit-bundle-"))
    try {
      await Bun.write(join(dist, "index.html"), '<script type="module" src="/assets/gone.js">')
      await expect(measureShell(dist)).rejects.toThrow("/assets/gone.js")
    } finally {
      await rm(dist, { recursive: true, force: true })
    }
  })

  test("KaTeX, Mermaid or DOMPurify in a shell file fails the check; in a lazy chunk it does not", async () => {
    const dist = await mkdtemp(join(tmpdir(), "audit-bundle-"))
    try {
      await mkdir(join(dist, "assets"))
      const files: Record<string, string> = {
        "index.html":
          '<script type="module" src="/assets/index.js"></script><link rel="modulepreload" href="/assets/vendor.js">',
        "assets/index.js": 'import("./katex.js");throw new Error("KaTeX parse error: "+e)',
        "assets/vendor.js": 'h.addHook("uponSanitizeElement",f)',
        "assets/katex.js": "KaTeX parse error",
        "assets/mermaid.js": "Syntax error in text",
      }
      for (const [path, content] of Object.entries(files))
        await Bun.write(join(dist, path), content)
      const leaked = await lazyLibrariesInShell(dist, await measureShell(dist))
      expect(leaked).toEqual(["KaTeX in /assets/index.js", "DOMPurify in /assets/vendor.js"])

      await Bun.write(join(dist, "assets/index.js"), 'import("./katex.js")')
      await Bun.write(join(dist, "assets/vendor.js"), "export const vendor = 1")
      expect(await lazyLibrariesInShell(dist, await measureShell(dist))).toEqual([])
    } finally {
      await rm(dist, { recursive: true, force: true })
    }
  })
})
