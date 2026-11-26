/**
 * The layer dependency rule: domain ← contracts / application ← infrastructure / presentation.
 * Each scope lists what its files must not import; `Bun.` marks runtime-specific code.
 */
import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"

const root = resolve(import.meta.dir, "../../..")

interface Scope {
  readonly name: string
  readonly dir: string
  /** Returns the rule a specifier breaks, if any. `file` is the importing file's absolute path. */
  readonly violates: (specifier: string, file: string) => string | undefined
  readonly forbidBun: boolean
}

const matches = (specifier: string, rule: string): boolean =>
  rule.endsWith("-")
    ? specifier.startsWith(rule)
    : specifier === rule || specifier.startsWith(`${rule}/`)

const firstMatch = (specifier: string, rules: ReadonlyArray<string>): string | undefined =>
  rules.find((rule) => matches(specifier, rule))

const resolvesInto = (specifier: string, file: string, target: string): boolean =>
  specifier.startsWith(".") &&
  (() => {
    const path = resolve(dirname(file), specifier)
    return path === target || path.startsWith(`${target}/`)
  })()

const TRANSPORT_EFFECT = ["effect/http", "effect/http-api", "effect/rpc", "effect/sql"]

const APPLICATION_FORBIDDEN = [
  "@audit/contracts",
  "@audit/infrastructure",
  "@audit/db",
  "drizzle-orm",
  "effect/sql",
  "@effect/sql-pg",
  "pg-boss",
  "nodemailer",
  "file-type",
  "better-auth",
  "hono",
  "@effect/ai-",
]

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

const scopes: ReadonlyArray<Scope> = [
  {
    name: "domain",
    dir: "packages/domain/src",
    forbidBun: true,
    violates: (specifier) => {
      if (specifier.startsWith(".")) return undefined
      if (specifier === "effect") return undefined
      if (specifier.startsWith("effect/") && firstMatch(specifier, TRANSPORT_EFFECT) === undefined)
        return undefined
      return specifier
    },
  },
  {
    name: "contracts",
    dir: "packages/contracts/src",
    forbidBun: true,
    violates: (specifier) =>
      firstMatch(specifier, ["@audit/application", "@audit/infrastructure", "@audit/db"]),
  },
  {
    name: "application",
    dir: "packages/application/src",
    forbidBun: true,
    violates: (specifier) =>
      specifier === "bun" || specifier.startsWith("bun:")
        ? "bun"
        : firstMatch(specifier, APPLICATION_FORBIDDEN),
  },
  {
    name: "infrastructure",
    dir: "packages/infrastructure/src",
    forbidBun: false,
    violates: (specifier, file) =>
      firstMatch(specifier, ["@audit/contracts", "hono"]) ??
      (resolvesInto(specifier, file, join(root, "apps")) ? "apps/" : undefined),
  },
  {
    name: "presentation",
    dir: "apps/server/src/presentation",
    forbidBun: false,
    violates: (specifier, file) => {
      const rule = firstMatch(specifier, PRESENTATION_FORBIDDEN)
      if (rule !== undefined) return rule
      if (resolvesInto(specifier, file, join(serverSrc, "composition"))) return "../composition/*"
      if (resolvesInto(specifier, file, join(serverSrc, "main.ts"))) return "../main.ts"
      if (resolvesInto(specifier, file, join(serverSrc, "cli.ts"))) return "../cli.ts"
      return undefined
    },
  },
]

/**
 * Violations that predate the rule, by file. The list only shrinks: an entry that is no longer a
 * violation fails the test too, so it has to be removed.
 */
const LEGACY: Record<string, ReadonlyArray<string>> = {
  "apps/server/src/presentation/collab/collab.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
    "effect/sql",
  ],
  "apps/server/src/presentation/http/services.ts": ["@audit/infrastructure", "effect/sql"],
  "apps/server/src/presentation/jobs/workers.ts": ["@audit/infrastructure", "effect/sql"],
  "packages/application/src/access.ts": ["drizzle-orm"],
  "packages/application/src/admin/commands.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "Bun.",
    "drizzle-orm",
  ],
  "packages/application/src/admin/maintenance.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/admin/operator.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/admin/passwords.ts": ["@audit/db", "@audit/infrastructure"],
  "packages/application/src/admin/queries.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/admin/retention.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "effect/sql",
  ],
  "packages/application/src/admin/secret-rotation.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/admin/signup.ts": ["@audit/db", "@audit/infrastructure", "drizzle-orm"],
  "packages/application/src/ai/actions.ts": ["@audit/infrastructure"],
  "packages/application/src/ai/assistant.ts": ["@audit/db", "@audit/infrastructure", "drizzle-orm"],
  "packages/application/src/ai/chunk.ts": ["Bun."],
  "packages/application/src/ai/commands.ts": ["@audit/db", "@audit/infrastructure", "drizzle-orm"],
  "packages/application/src/ai/conversations.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/ai/digest.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "Bun.",
    "drizzle-orm",
  ],
  "packages/application/src/ai/doc-upkeep.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/ai/embeddings.ts": ["@audit/infrastructure"],
  "packages/application/src/ai/indexing.ts": ["@audit/infrastructure", "drizzle-orm"],
  "packages/application/src/ai/models.ts": ["@audit/infrastructure"],
  "packages/application/src/ai/proposals.ts": ["@audit/db", "@audit/infrastructure", "drizzle-orm"],
  "packages/application/src/ai/providers.ts": ["@audit/db", "@audit/infrastructure", "drizzle-orm"],
  "packages/application/src/ai/queries.ts": ["@audit/db", "@audit/infrastructure", "drizzle-orm"],
  "packages/application/src/ai/reembed.ts": ["@audit/infrastructure", "drizzle-orm"],
  "packages/application/src/ai/requirements.ts": ["@audit/infrastructure", "effect/sql"],
  "packages/application/src/ai/retention.ts": ["@audit/infrastructure", "drizzle-orm"],
  "packages/application/src/ai/retrieval.ts": ["@audit/infrastructure", "drizzle-orm"],
  "packages/application/src/ai/settings.ts": ["@audit/db", "@audit/infrastructure", "drizzle-orm"],
  "packages/application/src/ai/sources.ts": ["@audit/infrastructure", "drizzle-orm"],
  "packages/application/src/ai/sync.ts": ["@audit/infrastructure", "drizzle-orm"],
  "packages/application/src/ai/tool-commands.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/ai/usage.ts": ["@audit/db", "@audit/infrastructure", "drizzle-orm"],
  "packages/application/src/authz.ts": ["@audit/db", "@audit/infrastructure", "drizzle-orm"],
  "packages/application/src/calendar/commands.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "Bun.",
    "drizzle-orm",
  ],
  "packages/application/src/calendar/queries.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/calendar/reminders.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/calendar/rows.ts": ["@audit/db"],
  "packages/application/src/chat/commands.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "Bun.",
    "drizzle-orm",
  ],
  "packages/application/src/chat/queries.ts": ["@audit/db", "@audit/infrastructure", "drizzle-orm"],
  "packages/application/src/chat/retention.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/chat/thread-doc.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/command.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
    "effect/sql",
  ],
  "packages/application/src/dev/seed-demo.ts": ["effect/sql"],
  "packages/application/src/docs/commands.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "Bun.",
    "drizzle-orm",
  ],
  "packages/application/src/docs/comments.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/docs/compaction.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/docs/content.ts": ["@audit/db", "@audit/infrastructure", "drizzle-orm"],
  "packages/application/src/docs/freshness.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/docs/queries.ts": ["@audit/db", "drizzle-orm"],
  "packages/application/src/docs/read.ts": ["@audit/db", "@audit/infrastructure", "drizzle-orm"],
  "packages/application/src/docs/versions.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/entities.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "Bun.",
    "drizzle-orm",
  ],
  "packages/application/src/files/cleanup.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/files/commands.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "Bun.",
    "drizzle-orm",
  ],
  "packages/application/src/files/media.ts": ["Bun.", "file-type"],
  "packages/application/src/files/queries.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/identity/accounts.ts": ["@audit/db", "@audit/infrastructure", "Bun."],
  "packages/application/src/identity/commands.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "Bun.",
    "drizzle-orm",
  ],
  "packages/application/src/identity/queries.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/identity/sessions.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/identity/setup-token.ts": ["@audit/infrastructure"],
  "packages/application/src/jobs.ts": ["@audit/infrastructure"],
  "packages/application/src/notifications/account-mail.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/notifications/commands.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/notifications/deliver.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/notifications/locale.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/notifications/mail.ts": ["nodemailer"],
  "packages/application/src/notifications/notify.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/notifications/push.ts": ["@audit/infrastructure"],
  "packages/application/src/notifications/queries.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/notifications/vapid.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/people/commands.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/people/export.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/projects/board-read.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/projects/commands.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "Bun.",
    "drizzle-orm",
  ],
  "packages/application/src/projects/queries.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/projects/read.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/projects/rebalance.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/realtime/presence.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/realtime/realtime.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/references.ts": ["@audit/db", "@audit/infrastructure", "drizzle-orm"],
  "packages/application/src/search/queries.ts": ["@audit/infrastructure", "drizzle-orm"],
  "packages/application/src/search/recent.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/search/reindex.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/tasks/cards.ts": ["@audit/db", "@audit/infrastructure", "drizzle-orm"],
  "packages/application/src/tasks/commands.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/tasks/queries.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/tasks/reminders.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/trail-chain.ts": ["@audit/infrastructure", "drizzle-orm"],
  "packages/application/src/trail-key.ts": ["@audit/db", "@audit/infrastructure", "drizzle-orm"],
  "packages/application/src/trail-queries.ts": [
    "@audit/db",
    "@audit/infrastructure",
    "drizzle-orm",
  ],
  "packages/application/src/trail.ts": ["@audit/db", "@audit/infrastructure"],
}

const sourceFiles = (dir: string): ReadonlyArray<string> => {
  const absolute = join(root, dir)
  let entries: ReadonlyArray<string>
  try {
    entries = readdirSync(absolute)
  } catch {
    return []
  }
  return entries.flatMap((entry) => {
    const path = join(absolute, entry)
    if (statSync(path).isDirectory()) return sourceFiles(relative(root, path))
    return /\.tsx?$/.test(entry) ? [path] : []
  })
}

const SPECIFIER = /\bfrom\s+"([^"]+)"|\bimport\s*\(\s*"([^"]+)"\s*\)/g

const violationsOf = (scope: Scope, file: string): ReadonlyArray<string> => {
  const text = readFileSync(file, "utf8")
  const found = new Set<string>()
  for (const match of text.matchAll(SPECIFIER)) {
    const rule = scope.violates(match[1] ?? match[2] ?? "", file)
    if (rule !== undefined) found.add(rule)
  }
  if (scope.forbidBun && /\bBun\./.test(text)) found.add("Bun.")
  return [...found].toSorted()
}

const actual = new Map<string, ReadonlyArray<string>>()
for (const scope of scopes) {
  for (const file of sourceFiles(scope.dir)) {
    const violations = violationsOf(scope, file)
    if (violations.length > 0) actual.set(relative(root, file), violations)
  }
}

describe("layer dependency rule", () => {
  test("no file imports across the rule beyond its legacy allowance", () => {
    const fresh: Array<string> = []
    for (const [file, violations] of actual) {
      const allowed = new Set(LEGACY[file] ?? [])
      for (const violation of violations) {
        if (!allowed.has(violation)) fresh.push(`${file}: ${violation}`)
      }
    }
    expect(fresh).toEqual([])
  })

  test("the legacy allowance lists only violations that still exist", () => {
    const stale: Array<string> = []
    for (const [file, allowed] of Object.entries(LEGACY)) {
      const current = new Set(actual.get(file) ?? [])
      for (const violation of allowed) {
        if (!current.has(violation)) stale.push(`${file}: ${violation}`)
      }
    }
    expect(stale).toEqual([])
  })
})
