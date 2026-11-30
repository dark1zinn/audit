/**
 * `bun test` preload (bunfig.toml): scopes happy-dom to the test files that ask for it.
 *
 * Every test file runs in one process with one global scope. A component test installs happy-dom
 * by importing `apps/web/test/dom.ts`, which replaces `Blob`, `File`, `Response`, `fetch`, `URL`,
 * `crypto`… with the DOM's own; a module runs once per process, so without this they stayed for
 * every file after it, and server tests that ran later read zips and uploads through happy-dom's
 * `Blob` and called the component tests' stand-in `fetch` (which file ran first depends on the
 * directory walk, so CI failed only sometimes).
 *
 * Each test file gets a first import of its own, `test-scope:<path>`, evaluated before the rest of
 * the file (its imports, top-level code and `beforeAll` included): files that import `test/dom.ts`
 * enter the DOM, every other file leaves it.
 */
import { plugin } from "bun"
import { join } from "node:path"

const DOM_ENV = join(import.meta.dir, "../apps/web/test/dom-env.ts")
const SCOPE = "test-scope:"
const USES_DOM = /\/test\/dom\.ts["']/

plugin({
  name: "test-dom-scope",
  setup(build) {
    build.onLoad({ filter: /\.test\.tsx?$/ }, async ({ path }) => {
      const source = await Bun.file(path).text()
      return {
        // On the first line, so stack traces keep their line numbers.
        contents: `import ${JSON.stringify(SCOPE + path)};${source}`,
        loader: path.endsWith(".tsx") ? "tsx" : "ts",
      }
    })
    build.onResolve({ filter: /^test-scope:/ }, ({ path }) => ({
      path: path.slice(SCOPE.length),
      namespace: "test-scope",
    }))
    build.onLoad({ filter: /.*/, namespace: "test-scope" }, async ({ path }) => {
      const usesDom = USES_DOM.test(await Bun.file(path).text())
      return {
        contents: usesDom
          ? `import { enterDom } from ${JSON.stringify(DOM_ENV)}; enterDom();`
          : `if ("happyDOM" in globalThis) (await import(${JSON.stringify(DOM_ENV)})).leaveDom();`,
        loader: "js",
      }
    })
  },
})
