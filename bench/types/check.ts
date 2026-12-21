import { spawnSync } from "node:child_process"
import { readFileSync, rmSync, writeFileSync } from "node:fs"
import { cpus } from "node:os"
import { join, resolve } from "node:path"

import { overBudget } from "../../scripts/budget.ts"
import { TABLE_COUNTS, writeFixture } from "./generate.ts"

const TOLERANCE = 0.15
const root = resolve(".")
const work = join(root, ".types-bench")
const file = join(root, "bench", "types", "baseline.json")
const tsc = join(root, "node_modules", ".bin", "tsc")

interface Measurement {
  readonly instantiations: number
  readonly checkTimeSeconds: number
}

interface Baseline {
  readonly machine: string
  readonly typescript: string
  readonly fixtures: Record<string, Measurement>
}

function measure(tables: number): Measurement {
  const dir = join(work, String(tables))
  writeFixture(dir, tables)
  const { status, stdout, stderr } = spawnSync(
    tsc,
    ["-p", dir, "--noEmit", "--extendedDiagnostics", "--singleThreaded"],
    { encoding: "utf8" },
  )
  if (status !== 0) throw new Error(`tsc failed on ${tables} tables\n${stdout}${stderr}`)
  const read = (label: string): number => {
    const match = new RegExp(`^${label}:\\s+([\\d.]+)`, "m").exec(stdout)
    if (!match) throw new Error(`tsc printed no "${label}"\n${stdout}`)
    return Number(match[1])
  }
  return { instantiations: read("Instantiations"), checkTimeSeconds: read("Check time") }
}

const fixtures: Record<string, Measurement> = {}
rmSync(work, { recursive: true, force: true })
try {
  for (const tables of TABLE_COUNTS) {
    const result = measure(tables)
    fixtures[String(tables)] = result
    console.log(
      `${tables} tables: ${result.instantiations} instantiations, check time ${result.checkTimeSeconds}s`,
    )
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}

if (process.argv.includes("--update")) {
  const baseline: Baseline = {
    machine: cpus()[0]?.model.trim() ?? "unknown",
    typescript: spawnSync(tsc, ["--version"], { encoding: "utf8" }).stdout.trim().split(" ").pop()!,
    fixtures,
  }
  writeFileSync(file, JSON.stringify(baseline, null, 2) + "\n")
} else {
  const baseline = JSON.parse(readFileSync(file, "utf8")) as Baseline
  const counts = (from: Record<string, Measurement>) =>
    Object.fromEntries(
      Object.entries(from).map(([name, m]) => [`${name} tables`, m.instantiations]),
    )
  const problems = overBudget(counts(fixtures), counts(baseline.fixtures), TOLERANCE)
  for (const problem of problems) console.error(`instantiations, ${problem}`)
  if (problems.length > 0) {
    console.error(
      "If the growth is meant, run `bun run types:budget --update` and commit bench/types/baseline.json.",
    )
    process.exit(1)
  }
}
