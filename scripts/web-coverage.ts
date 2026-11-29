/**
 * Runs the web unit and component tests with coverage and fails when line or function coverage of
 * `apps/web/src/components` drops below the floor. Raise the floor when coverage grows; never
 * lower it to let a change pass.
 *
 * Bun reports only the files the tests load, so a component no test imports is not counted.
 */
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

/** Percentages, the measured values rounded down when the floor was last raised. */
const FLOOR = { lines: 51, functions: 50 }

const SCOPE = "apps/web/src/components/"

interface Tally {
  found: number
  hit: number
}

/** Sums lcov line (`LF`/`LH`) and function (`FNF`/`FNH`) totals of the files under `SCOPE`. */
const tally = (lcov: string) => {
  const totals = { files: 0, lines: { found: 0, hit: 0 }, functions: { found: 0, hit: 0 } }
  let inScope = false
  for (const entry of lcov.split("\n")) {
    const [key, value = ""] = entry.split(":", 2)
    if (key === "SF") {
      inScope = value.startsWith(SCOPE)
      if (inScope) totals.files += 1
    }
    if (!inScope) continue
    if (key === "LF") totals.lines.found += Number(value)
    if (key === "LH") totals.lines.hit += Number(value)
    if (key === "FNF") totals.functions.found += Number(value)
    if (key === "FNH") totals.functions.hit += Number(value)
  }
  return totals
}

const percent = ({ found, hit }: Tally) => (found === 0 ? 100 : (hit / found) * 100)

const dir = await mkdtemp(join(tmpdir(), "web-coverage-"))
let lcov: string
try {
  const run = Bun.spawnSync(
    [
      process.execPath,
      "test",
      "--coverage",
      "--coverage-reporter=lcov",
      `--coverage-dir=${dir}`,
      "apps/web/src",
    ],
    { stdout: "inherit", stderr: "inherit" },
  )
  if (run.exitCode !== 0) {
    console.error("The web tests failed.")
    process.exitCode = 1
  }
  lcov = await Bun.file(join(dir, "lcov.info")).text()
} finally {
  await rm(dir, { recursive: true, force: true })
}

if (process.exitCode !== 1) {
  const totals = tally(lcov)
  const measured = { lines: percent(totals.lines), functions: percent(totals.functions) }
  console.log(
    `${SCOPE} (${totals.files} files loaded): ` +
      `lines ${measured.lines.toFixed(2)}% (floor ${FLOOR.lines}%), ` +
      `functions ${measured.functions.toFixed(2)}% (floor ${FLOOR.functions}%)`,
  )
  const below = (["lines", "functions"] as const).filter((kind) => measured[kind] < FLOOR[kind])
  if (below.length > 0) {
    console.error(`Coverage of ${SCOPE} fell below the floor: ${below.join(", ")}.`)
    process.exitCode = 1
  }
}
