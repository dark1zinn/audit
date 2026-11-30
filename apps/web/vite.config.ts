import { lingui } from "@lingui/vite-plugin"
import { tanstackRouter } from "@tanstack/router-plugin/vite"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { fileURLToPath, URL } from "node:url"
import { defineConfig, type Plugin, type ProxyOptions } from "vite"
import { VitePWA } from "vite-plugin-pwa"
import { lazyLibraryFiles, type BuiltFile } from "./precache.ts"

const API_ORIGIN = "http://localhost:3000"
const linguiConfigPath = fileURLToPath(
  new URL("../../packages/i18n/lingui.config.ts", import.meta.url),
)

/** Files of on-demand libraries (KaTeX, Mermaid, DOMPurify…), found once the bundle is written. */
let lazyFiles = new Set<string>()
const findLazyFiles: Plugin = {
  name: "audit:lazy-library-files",
  apply: "build",
  generateBundle(_options, bundle) {
    lazyFiles = lazyLibraryFiles(bundle as unknown as Record<string, BuiltFile>)
  },
}

// The browser's Origin is the Vite origin; the API checks Origin against AUDIT_URL, so rewrite it.
const proxy = {
  "/api": {
    target: API_ORIGIN,
    changeOrigin: false,
    configure: (p) => p.on("proxyReq", (req) => req.setHeader("origin", API_ORIGIN)),
  },
  "/files": {
    target: API_ORIGIN,
    changeOrigin: false,
    configure: (p) => p.on("proxyReq", (req) => req.setHeader("origin", API_ORIGIN)),
  },
  "/ical": {
    target: API_ORIGIN,
    changeOrigin: false,
    configure: (p) => p.on("proxyReq", (req) => req.setHeader("origin", API_ORIGIN)),
  },
  "/rpc": {
    target: API_ORIGIN.replace("http", "ws"),
    ws: true,
    changeOrigin: false,
    configure: (p) => p.on("proxyReqWs", (req) => req.setHeader("origin", API_ORIGIN)),
  },
  "/collab": {
    target: API_ORIGIN.replace("http", "ws"),
    ws: true,
    changeOrigin: false,
    configure: (p) => p.on("proxyReqWs", (req) => req.setHeader("origin", API_ORIGIN)),
  },
} satisfies Record<string, ProxyOptions>

export default defineConfig({
  plugins: [
    tanstackRouter({ target: "react", autoCodeSplitting: true }),
    react(),
    tailwindcss(),
    ...lingui({ macroTransform: true, configPath: linguiConfigPath }),
    findLazyFiles,
    VitePWA({
      strategies: "injectManifest",
      srcDir: "src",
      filename: "sw.ts",
      injectRegister: false,
      registerType: "autoUpdate",
      devOptions: { enabled: false },
      manifest: {
        name: "audit",
        short_name: "audit",
        display: "standalone",
        theme_color: "#4f46e5",
        background_color: "#ffffff",
        icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" }],
      },
      injectManifest: {
        globPatterns: ["**/*.{js,css,html,svg,png,woff2}"],
        // On-demand libraries are cached when first used (`src/sw.ts`), not precached for all.
        manifestTransforms: [
          async (entries) => ({
            manifest: entries.filter((entry) => !lazyFiles.has(entry.url)),
            warnings: [],
          }),
        ],
      },
    }),
  ],
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  server: { port: 5173, proxy },
  preview: { host: "localhost", port: 4173, proxy },
})
