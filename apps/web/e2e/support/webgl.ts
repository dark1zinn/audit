import { test, type Page } from "@playwright/test"

/**
 * The graph view draws with WebGL 2 (Sigma). A local headless Chromium may have none (no usable
 * GPU and no SwiftShader), so graph specs skip there with the reason. On GitHub Actions they must
 * run, so a missing WebGL 2 fails the spec instead of hiding it. The check is `GITHUB_ACTIONS`,
 * not `CI`: the nix dev shell sets `CI=true` for local runs too.
 */
export const requireWebGL2 = async (page: Page) => {
  const supported = await page.evaluate(
    () => document.createElement("canvas").getContext("webgl2") !== null,
  )
  if (supported) return
  if (process.env.GITHUB_ACTIONS === "true") {
    throw new Error("WebGL 2 is not available on GitHub Actions; the graph view cannot be tested")
  }
  test.skip(true, "This browser has no WebGL 2 (no GPU or SwiftShader); the graph needs it")
}
