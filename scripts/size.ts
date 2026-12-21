import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { gzipSync } from "node:zlib"

import { build } from "esbuild"

import { overBudget } from "./budget.ts"

const TOLERANCE = 0.05
const root = resolve(".")
const work = join(root, ".size-check")
const file = join(root, "bench", "size.json")

const entry = (dialect: string) => `import { defineSchema, integer, sumak, text } from "sumak"
import { ${dialect}Dialect } from "sumak/${dialect}"

const db = sumak({
  dialect: ${dialect}Dialect(),
  schema: defineSchema({
    tables: { users: { id: integer().primaryKey(), name: text().notNull() } },
  }),
})
export const query = (id) =>
  db.selectFrom("users").select("id", "name").where(({ users }) => users.id.eq(id)).toSQL()
`

async function bundle(path: string, platform: "neutral" | "browser"): Promise<Uint8Array> {
  const result = await build({
    entryPoints: [path],
    bundle: true,
    format: "esm",
    platform,
    minify: true,
    write: false,
    logLevel: "error",
  })
  return result.outputFiles[0]!.contents
}

const sizes: Record<string, number> = {}
rmSync(work, { recursive: true, force: true })
mkdirSync(work)
try {
  for (const dialect of ["pg", "mysql", "sqlite", "mssql"]) {
    const path = join(work, `${dialect}.mjs`)
    writeFileSync(path, entry(dialect))
    const neutral = await bundle(path, "neutral")
    await bundle(path, "browser")
    sizes[dialect] = gzipSync(neutral, { level: 9 }).length
    console.log(`sumak/${dialect}: ${neutral.length} bytes minified, ${sizes[dialect]} gzipped`)
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}

if (process.argv.includes("--update")) {
  writeFileSync(file, JSON.stringify(sizes, null, 2) + "\n")
} else {
  const problems = overBudget(sizes, JSON.parse(readFileSync(file, "utf8")), TOLERANCE)
  for (const problem of problems) console.error(problem)
  if (problems.length > 0) {
    console.error("If the growth is meant, run `bun run size --update` and commit bench/size.json.")
    process.exit(1)
  }
}
