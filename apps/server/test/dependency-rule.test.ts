/**
 * The layer dependency rule: domain ← contracts / application ← infrastructure / presentation.
 * Domain, contracts and application list what they may import; infrastructure and presentation
 * list what they must not. Relative imports must stay inside the file's package, and `Bun.` marks
 * runtime-specific code.
 *
 * Around the layers:
 * - Composition roots (`apps/server/src` outside `presentation/`: `main.ts`, `cli.ts`,
 *   `composition/`, …) wire every layer, so they may import any package. They reach presentation
 *   only through its entry modules (the app, socket and job wiring), never its internals, and do
 *   no HTTP routing themselves (no `hono`).
 * - `packages/db` (schema and migrations) is a leaf: Drizzle only.
 * - `packages/editor` and `packages/i18n` are libraries shared by the web and the server: no
 *   `@audit/*` package and no runtime (`bun`, `node:*`, `Bun.`). Their own tests are not scanned.
 */
import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"

const root = resolve(import.meta.dir, "../../..")

interface Scope {
  readonly name: string
  /** The files checked. */
  readonly dir: string
  /** Relative imports must resolve inside this directory. */
  readonly packageDir: string
  /**
   * Returns the rule a specifier breaks, if any. `target` is the absolute path a relative specifier
   * resolves to.
   */
  readonly violates: (specifier: string, target: string | undefined) => string | undefined
  readonly forbidBun: boolean
  /** Files under `dir` the scope does not cover. */
  readonly excludes?: (path: string) => boolean
}

const matches = (specifier: string, rule: string): boolean =>
  specifier === rule || specifier.startsWith(`${rule}/`)

const firstMatch = (specifier: string, rules: ReadonlyArray<string>): string | undefined =>
  rules.find((rule) => matches(specifier, rule))

const isInside = (path: string, dir: string): boolean => path === dir || path.startsWith(`${dir}/`)

/** Effect modules that speak a transport or a database rather than the domain. */
const TRANSPORT_EFFECT = [
  "effect/http",
  "effect/http-api",
  "effect/rpc",
  "effect/socket",
  "effect/sql",
]

const effectExcept = (specifier: string, excluded: ReadonlyArray<string>): boolean =>
  specifier === "effect" ||
  (specifier.startsWith("effect/") && firstMatch(specifier, excluded) === undefined)

/** Allow-list scopes: any bare specifier the predicate refuses is a violation. */
const allowOnly =
  (allowed: (specifier: string) => boolean) =>
  (specifier: string, target: string | undefined): string | undefined =>
    target !== undefined || allowed(specifier) ? undefined : specifier

const APPLICATION_ALLOWED = ["@audit/domain", "@audit/editor", "@audit/i18n", "rrule-temporal"]

const INFRASTRUCTURE_FORBIDDEN = ["@audit/contracts", "@audit/server", "@audit/web", "hono"]

const PRESENTATION_FORBIDDEN = [
  "@audit/infrastructure",
  "@audit/db",
  "drizzle-orm",
  "effect/sql",
  "@effect/sql-pg",
  "pg-boss",
  "better-auth",
]

const serverSrc = join(root, "apps/server/src")
const presentation = join(serverSrc, "presentation")

/** The presentation modules composition roots may import: what they wire, not how it works. */
const PRESENTATION_ENTRIES = [
  "collab/collab.ts",
  "http/app.ts",
  "http/body.ts",
  "http/middleware/client-ip.ts",
  "jobs/workers.ts",
  "realtime/rpc.ts",
  "realtime/socket-tracker.ts",
  "realtime/websocket.ts",
  "socket-data.ts",
].map((entry) => join(presentation, entry))

/** Shared web and server libraries: no workspace package, no runtime. */
const sharedLibrary = allowOnly(
  (specifier) =>
    !specifier.startsWith("@audit/") &&
    specifier !== "bun" &&
    !specifier.startsWith("bun:") &&
    !specifier.startsWith("node:"),
)

const isTestFile = (path: string): boolean => /\.test\.[cm]?[jt]sx?$/.test(path)

const scopes: ReadonlyArray<Scope> = [
  {
    name: "domain",
    dir: "packages/domain/src",
    packageDir: "packages/domain",
    forbidBun: true,
    violates: allowOnly((specifier) => effectExcept(specifier, TRANSPORT_EFFECT)),
  },
  {
    name: "contracts",
    dir: "packages/contracts/src",
    packageDir: "packages/contracts",
    forbidBun: true,
    violates: allowOnly(
      (specifier) => effectExcept(specifier, ["effect/sql"]) || matches(specifier, "@audit/domain"),
    ),
  },
  {
    name: "application",
    dir: "packages/application/src",
    packageDir: "packages/application",
    forbidBun: true,
    violates: allowOnly(
      (specifier) =>
        effectExcept(specifier, TRANSPORT_EFFECT) ||
        firstMatch(specifier, APPLICATION_ALLOWED) !== undefined ||
        specifier === "node:crypto",
    ),
  },
  {
    name: "infrastructure",
    dir: "packages/infrastructure/src",
    packageDir: "packages/infrastructure",
    forbidBun: false,
    violates: (specifier) => firstMatch(specifier, INFRASTRUCTURE_FORBIDDEN),
  },
  {
    name: "presentation",
    dir: "apps/server/src/presentation",
    packageDir: "apps/server",
    forbidBun: false,
    // Composition roots and the other server modules sit beside presentation, not under it.
    violates: (specifier, target) =>
      target === undefined
        ? firstMatch(specifier, PRESENTATION_FORBIDDEN)
        : isInside(target, serverSrc) && !isInside(target, presentation)
          ? relative(root, target)
          : undefined,
  },
  {
    name: "composition",
    dir: "apps/server/src",
    packageDir: "apps/server",
    forbidBun: false,
    excludes: (path) => isInside(path, presentation),
    violates: (specifier, target) =>
      target === undefined
        ? firstMatch(specifier, ["hono", "@audit/web"])
        : isInside(target, presentation) && !PRESENTATION_ENTRIES.includes(target)
          ? relative(root, target)
          : undefined,
  },
  {
    name: "db",
    dir: "packages/db/src",
    packageDir: "packages/db",
    forbidBun: true,
    violates: allowOnly((specifier) => matches(specifier, "drizzle-orm")),
  },
  {
    name: "editor",
    dir: "packages/editor/src",
    packageDir: "packages/editor",
    forbidBun: true,
    excludes: isTestFile,
    violates: sharedLibrary,
  },
  {
    name: "i18n",
    dir: "packages/i18n/src",
    packageDir: "packages/i18n",
    forbidBun: true,
    // Compiled catalogs are generated data: their strings ("re-import (.zip)") are not imports.
    excludes: (file) => isTestFile(file) || /\/locales\/[^/]+\/messages\.ts$/.test(file),
    violates: sharedLibrary,
  },
]

const SOURCE = /\.[cm]?[jt]sx?$/

const sourceFiles = (dir: string): ReadonlyArray<string> => {
  let entries: ReadonlyArray<string>
  try {
    entries = readdirSync(dir)
  } catch {
    return []
  }
  return entries.flatMap((entry) => {
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) return sourceFiles(path)
    return SOURCE.test(entry) ? [path] : []
  })
}

const transpilers = {
  ts: new Bun.Transpiler({ loader: "ts" }),
  tsx: new Bun.Transpiler({ loader: "tsx" }),
}

/**
 * The scanner drops imports TypeScript erases, so type-only clauses are rewritten as value ones
 * first: `import type`, `export type { … } from`, and inline `{ type X }` specifiers.
 */
const withTypeImportsAsValues = (text: string): string =>
  text
    .replaceAll(/\b(import|export)\s+type(?=\s*[{*])/g, "$1")
    .replaceAll(/\bimport\s+type\s+(?!from\s*["'])(?=[\w$])/g, "import ")
    .replaceAll(/\b(?:import|export)\s*(?:[\w$]+\s*,\s*)?\{[^}]*\}/g, (clause) =>
      clause.replaceAll(/([{,]\s*)type\s+(?=[\w$])/g, "$1"),
    )

/** `import("x")` in a type position (`typeof import("x")`), which no transpiler reports. */
const IMPORT_CALL = /\bimport\s*\(\s*(["'`])([^"'`$\n]+)\1\s*\)/g

/** `import(expr)` or `require(expr)` whose specifier is computed and so cannot be checked. */
const COMPUTED_IMPORT = /\b(?:import|require)\s*\(\s*(?!(["'`])[^"'`$\n]*\1\s*\))/

/** Every specifier `text` imports: static, side-effect, re-export, type-only, `require`, dynamic. */
const specifiersOf = (text: string, file: string): ReadonlyArray<string> => {
  const transpiler = file.endsWith("x") ? transpilers.tsx : transpilers.ts
  const scanned = transpiler
    .scanImports(withTypeImportsAsValues(text.replace(/^#!.*/, "")))
    .map((entry) => entry.path)
  const called = [...text.matchAll(IMPORT_CALL)].map((match) => match[2] ?? "")
  return [...new Set([...scanned, ...called])]
}

const violationsIn = (scope: Scope, file: string, text: string): ReadonlyArray<string> => {
  const found = new Set<string>()
  for (const specifier of specifiersOf(text, file)) {
    const target =
      specifier.startsWith(".") || specifier.startsWith("/")
        ? resolve(dirname(file), specifier)
        : undefined
    if (target !== undefined && !isInside(target, join(root, scope.packageDir))) {
      found.add(`outside ${scope.packageDir}: ${relative(root, target)}`)
      continue
    }
    const rule = scope.violates(specifier, target)
    if (rule !== undefined) found.add(rule)
  }
  if (COMPUTED_IMPORT.test(text)) found.add("computed import")
  if (scope.forbidBun && /\bBun\s*[.[]/.test(text)) found.add("Bun.")
  return [...found].toSorted()
}

const scopeNamed = (name: string): Scope => scopes.find((scope) => scope.name === name)!

describe("layer dependency rule", () => {
  test("no file imports across the rule", () => {
    const violations: Array<string> = []
    for (const scope of scopes) {
      for (const file of sourceFiles(join(root, scope.dir))) {
        if (scope.excludes?.(file) === true) continue
        for (const rule of violationsIn(scope, file, readFileSync(file, "utf8")))
          violations.push(`${relative(root, file)}: ${rule}`)
      }
    }
    expect(violations).toEqual([])
  })

  test("the scanner sees every import form", () => {
    const file = join(root, "packages/application/src/tasks/probe.ts")
    const source = [
      `import 'side-effect-single'`,
      `import "side-effect-double"`,
      `import type { SQL } from "drizzle-orm"`,
      `import { type Hono } from "hono"`,
      `import pg, { type Pool } from "pg-boss"`,
      `export type { Server } from "bun"`,
      `export * from "@audit/infrastructure/database"`,
      `const fs = require('node:fs')`,
      "const http = await import(`effect/http`)",
      `type Socket = typeof import("effect/socket")`,
      `const rpc = import("effect/rpc")`,
      `import { db } from "../../../db/src/schema.ts"`,
      `import { ok } from "../shared/ids.ts"`,
      `import { Effect } from "effect"`,
    ].join("\n")
    expect(violationsIn(scopeNamed("application"), file, source)).toEqual([
      "@audit/infrastructure/database",
      "bun",
      "drizzle-orm",
      "effect/http",
      "effect/rpc",
      "effect/socket",
      "hono",
      "node:fs",
      "outside packages/application: packages/db/src/schema.ts",
      "pg-boss",
      "side-effect-double",
      "side-effect-single",
    ])
  })

  test("computed imports and the Bun global are refused where the layer is runtime-free", () => {
    const file = join(root, "packages/domain/src/probe.ts")
    const source = "const m = await import(`./${name}.ts`)\nconst id = Bun.randomUUIDv7()"
    expect(violationsIn(scopeNamed("domain"), file, source)).toEqual(["Bun.", "computed import"])
  })

  test("contracts accept only effect and the domain", () => {
    const file = join(root, "packages/contracts/src/probe.ts")
    const source = [
      `import { sql } from "drizzle-orm"`,
      `import { Hono } from "hono"`,
      `import { serve } from "bun"`,
      `import { SqlClient } from "effect/sql"`,
      `import { HttpApi } from "effect/http-api"`,
      `import { NotFound } from "@audit/domain/errors"`,
    ].join("\n")
    expect(violationsIn(scopeNamed("contracts"), file, source)).toEqual([
      "bun",
      "drizzle-orm",
      "effect/sql",
      "hono",
    ])
  })

  test("presentation stays out of the composition roots and other packages", () => {
    const file = join(root, "apps/server/src/presentation/http/app.ts")
    const source = [
      `import { layers } from "../../composition/layers.ts"`,
      `import { startServer } from '../../main.ts'`,
      `import { Db } from "../../../../../packages/infrastructure/src/database.ts"`,
      `import pkg from "../../../package.json"`,
      `import { mountApi } from "./contract/mount.ts"`,
    ].join("\n")
    expect(violationsIn(scopeNamed("presentation"), file, source)).toEqual([
      "apps/server/src/composition/layers.ts",
      "apps/server/src/main.ts",
      "outside apps/server: packages/infrastructure/src/database.ts",
    ])
  })

  test("composition roots reach presentation only through its entry modules", () => {
    const file = join(root, "apps/server/src/main.ts")
    const source = [
      `import { createHttpApp } from "./presentation/http/app.ts"`,
      `import { codec } from "./presentation/http/contract/codec.ts"`,
      `import { Hono } from "hono"`,
      `import { makeAuth } from "@audit/infrastructure/auth/better-auth"`,
    ].join("\n")
    expect(violationsIn(scopeNamed("composition"), file, source)).toEqual([
      "apps/server/src/presentation/http/contract/codec.ts",
      "hono",
    ])
  })

  test("shared libraries and the schema package stay leaves", () => {
    const library = [
      `import { Editor } from "@tiptap/core"`,
      `import { Actor } from "@audit/domain/actor"`,
      `import { readFile } from "node:fs"`,
    ].join("\n")
    expect(
      violationsIn(scopeNamed("editor"), join(root, "packages/editor/src/probe.ts"), library),
    ).toEqual(["@audit/domain/actor", "node:fs"])
    const schema = [
      `import { pgTable } from "drizzle-orm/pg-core"`,
      `import { Effect } from "effect"`,
    ]
    expect(
      violationsIn(scopeNamed("db"), join(root, "packages/db/src/probe.ts"), schema.join("\n")),
    ).toEqual(["effect"])
  })
})
