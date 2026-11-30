import { mock } from "bun:test"
import { enterDom } from "./dom-env.ts"
import * as lingui from "./lingui-macro.ts"

// Import this file first in every component test. Its module runs once per `bun test` process,
// so on its own the DOM would stay installed for every later file; the root preload
// (scripts/test-dom-scope.ts) installs it again for each file that imports this one and takes it
// away for every other file, so server tests keep Bun's own globals.
enterDom()

mock.module("@lingui/react/macro", () => lingui)
mock.module("@lingui/core/macro", () => ({ t: lingui.t }))
