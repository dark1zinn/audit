/**
 * The layer dependency rule: domain ← contracts / application ← infrastructure / presentation.
 * Domain, contracts and application list what they may import; infrastructure and presentation
 * list what they must not. Relative imports must stay inside the file's package, and `Bun.` marks
 * runtime-specific code.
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
  const scanned = transpiler.scanImports(withTypeImportsAsValues(text)).map((entry) => entry.path)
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
})
