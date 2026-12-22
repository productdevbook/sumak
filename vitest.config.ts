import { readdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"

import { defineConfig } from "vitest/config"

const testFiles = ["test", "bench"]
  .flatMap((dir) =>
    readdirSync(dir, { recursive: true, encoding: "utf8" }).map(
      (f) => `${dir}/${f.replaceAll("\\", "/")}`,
    ),
  )
  .filter((f) => f.endsWith(".test.ts"))
  .sort()

const usesPglite = /pglite|@electric-sql/i
// A file that touches process, globals, vi, the unsafe-SQL handler or node I/O may leave state
// behind, so it keeps a fresh module graph; everything else shares one per worker.
const touchesGlobalState =
  /\bvi\b|\bprocess\b|globalThis|setUnsafeWarnHandler|Symbol\.for|from "node:|\brequire\(/

const runsUnderBun = /from "bun:test"/

const pglite: string[] = []
const pgliteIsolated: string[] = []
const isolated: string[] = []
const unit: string[] = []
for (const file of testFiles) {
  const source = readFileSync(file, "utf8")
  if (runsUnderBun.test(source)) continue
  if (usesPglite.test(source))
    (touchesGlobalState.test(source) ? pgliteIsolated : pglite).push(file)
  else if (file.startsWith("bench/") || touchesGlobalState.test(source)) isolated.push(file)
  else unit.push(file)
}

const sqliteAlias: Record<string, string> = process.env.SUMAK_SQLITE_BINDING
  ? { "better-sqlite3": resolve("test/helpers/better-sqlite3-binding.ts") }
  : {}

export default defineConfig({
  resolve: { alias: sqliteAlias },
  test: {
    testTimeout: 15000,
    projects: [
      {
        extends: true,
        test: { name: "unit", include: unit, isolate: false },
      },
      {
        extends: true,
        test: { name: "isolated", include: isolated },
      },
      {
        // Files share one PGlite engine per worker (test/integration/shared-pglite.ts), so the
        // module graph must survive between files. More than ~4 engines booting at once contend
        // and blow the timeout. A different maxWorkers needs its own groupOrder, so this
        // project runs after the other two.
        extends: true,
        test: {
          name: "pglite",
          include: pglite,
          isolate: false,
          maxWorkers: 4,
          sequence: { groupOrder: 1 },
        },
      },
      {
        extends: true,
        test: {
          name: "pglite-isolated",
          include: pgliteIsolated,
          maxWorkers: 4,
          sequence: { groupOrder: 2 },
        },
      },
    ],
  },
})
