/**
 * `bun run check:bundle`: fails when the web app shell grows past its budget.
 *
 * The shell is everything `apps/web/dist/index.html` makes the browser fetch before the first
 * route renders: the HTML itself, its classic and module scripts, the module preloads Vite
 * injects for the entry's static imports, and the stylesheets. Route chunks and lazily imported
 * libraries (calendar, editor extras, graph, math) are left out on purpose: they load on demand,
 * and this check exists so they stay that way. Sizes are gzip level 9, as served.
 *
 * Run `bun run build:web` first. `--json` prints the measurement for tooling.
 */
import { join } from "node:path"
import { gzipSync } from "node:zlib"

/** The Part 2 budget for the shell, in gzipped bytes. */
export const SHELL_BUDGET = 300 * 1024

const ASSET_REFERENCE =
  /<(?:script[^>]*\ssrc|link[^>]*\srel="(?:modulepreload|stylesheet)"[^>]*\shref)="([^"]+)"/g

export interface ShellAsset {
  readonly path: string
  readonly gzipBytes: number
}

/** Local asset paths `index.html` loads up front, in document order and without duplicates. */
export const shellAssets = (html: string): ReadonlyArray<string> => {
  const seen = new Set<string>()
  for (const match of html.matchAll(ASSET_REFERENCE)) {
    const path = match[1] ?? ""
    if (path.startsWith("/") && !path.startsWith("//")) seen.add(path)
  }
  return [...seen]
}

const gzipSize = (bytes: Uint8Array) => gzipSync(bytes, { level: 9 }).byteLength

/** Measures the shell of a built `dist` directory. */
export const measureShell = async (dist: string): Promise<ReadonlyArray<ShellAsset>> => {
  const html = await Bun.file(join(dist, "index.html")).bytes()
  const assets: ShellAsset[] = [{ path: "/index.html", gzipBytes: gzipSize(html) }]
  for (const path of shellAssets(new TextDecoder().decode(html))) {
    const file = Bun.file(join(dist, path))
    if (!(await file.exists())) throw new Error(`index.html references a missing file: ${path}`)
    assets.push({ path, gzipBytes: gzipSize(await file.bytes()) })
  }
  return assets
}

const kb = (bytes: number) => `${(bytes / 1024).toFixed(1)} KB`

if (import.meta.main) {
  const dist = join(import.meta.dir, "../apps/web/dist")
  if (!(await Bun.file(join(dist, "index.html")).exists())) {
    console.error("apps/web/dist/index.html is missing; run `bun run build:web` first.")
    process.exit(2)
  }
  const assets = await measureShell(dist)
  const total = assets.reduce((sum, asset) => sum + asset.gzipBytes, 0)
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ total, budget: SHELL_BUDGET, assets }))
  } else {
    for (const asset of assets.toSorted((a, b) => b.gzipBytes - a.gzipBytes)) {
      console.log(`${kb(asset.gzipBytes).padStart(10)}  ${asset.path}`)
    }
    console.log(`${kb(total).padStart(10)}  app shell, gzipped (budget ${kb(SHELL_BUDGET)})`)
  }
  if (total > SHELL_BUDGET) {
    console.error(
      `The app shell is ${kb(total - SHELL_BUDGET)} over its ${kb(SHELL_BUDGET)} budget.`,
    )
    process.exit(1)
  }
}
