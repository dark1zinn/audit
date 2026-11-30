import { test, type Page } from "@playwright/test"

/**
 * The graph view draws with WebGL 2 (Sigma). Locally a headless Chromium may have none (no usable
 * GPU and no SwiftShader), so graph specs skip there with the reason; in CI they must run, so a
 * missing WebGL 2 fails the spec instead of hiding it.
 */
export const requireWebGL2 = async (page: Page) => {
  const supported = await page.evaluate(
    () => document.createElement("canvas").getContext("webgl2") !== null,
  )
  if (supported) return
  if (process.env.CI !== undefined && process.env.CI !== "") {
    throw new Error("WebGL 2 is not available in the CI browser; the graph view cannot be tested")
  }
  test.skip(true, "This browser has no WebGL 2 (no GPU or SwiftShader); the graph needs it")
}
