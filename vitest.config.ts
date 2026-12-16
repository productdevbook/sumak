import { readdirSync, readFileSync } from "node:fs"

import { defineConfig } from "vitest/config"

const testFiles = ["test", "bench"]
  .flatMap((dir) =>
    readdirSync(dir, { recursive: true, encoding: "utf8" }).map((f) => `${dir}/${f}`),
  )
  .filter((f) => f.endsWith(".test.ts"))
  .sort()

const usesPglite = /pglite|@electric-sql/i
// A file that touches process, globals, vi, the unsafe-SQL handler or node I/O may leave state
// behind, so it keeps a fresh module graph; everything else shares one per worker.
const touchesGlobalState =
  /\bvi\b|\bprocess\b|globalThis|setUnsafeWarnHandler|Symbol\.for|from "node:|\brequire\(/

const pglite: string[] = []
const isolated: string[] = []
const unit: string[] = []
for (const file of testFiles) {
  const source = readFileSync(file, "utf8")
  if (usesPglite.test(source)) pglite.push(file)
  else if (file.startsWith("bench/") || touchesGlobalState.test(source)) isolated.push(file)
  else unit.push(file)
}

export default defineConfig({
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
        // Each file boots its own PGlite WASM engine in beforeAll; more than ~4 at once contend
        // and blow the timeout. A different maxWorkers needs its own groupOrder, so this
        // project runs after the other two.
        extends: true,
        test: { name: "pglite", include: pglite, maxWorkers: 4, sequence: { groupOrder: 1 } },
      },
    ],
  },
})
