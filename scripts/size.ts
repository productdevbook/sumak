import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { gzipSync } from "node:zlib"

import { build } from "esbuild"
import type { BuildOptions } from "esbuild"

import { firstLoad, overBudget } from "./budget.ts"

const TOLERANCE = 0.05
const root = resolve(".")
const work = join(root, ".size-check")
const file = join(root, "bench", "size.json")

const app = (
  dialect: string,
  body: string,
) => `import { defineSchema, integer, sumak, text } from "sumak"
import { ${dialect}Dialect } from "sumak/${dialect}"

const db = sumak({
  dialect: ${dialect}Dialect(),
  schema: defineSchema({
    tables: { users: { id: integer().primaryKey(), name: text().notNull() } },
  }),
})
${body}`

const SELECT = `export const query = (id) =>
  db.selectFrom("users").select("id", "name").where(({ users }) => users.id.eq(id)).toSQL()
`
const WRITES = `export const add = (id, name) => db.insertInto("users").values({ id, name }).toSQL()
export const rename = (id, name) =>
  db.update("users").set({ name }).where(({ users }) => users.id.eq(id)).toSQL()
export const remove = (id) => db.deleteFrom("users").where(({ users }) => users.id.eq(id)).toSQL()
`

const gzipped = (contents: Uint8Array): number => gzipSync(contents, { level: 9 }).length

const options = (path: string): BuildOptions => ({
  entryPoints: [path],
  bundle: true,
  format: "esm",
  platform: "neutral",
  minify: true,
  logLevel: "error",
})

async function whole(path: string, platform: "neutral" | "browser"): Promise<Uint8Array> {
  const result = await build({ ...options(path), platform, write: false })
  return result.outputFiles[0]!.contents
}

/** What an application loads before its first query when its bundler splits the code. */
async function firstChunk(path: string): Promise<number> {
  const { metafile, outputFiles } = await build({
    ...options(path),
    splitting: true,
    outdir: work,
    write: false,
    metafile: true,
  })
  const loaded = new Set(firstLoad(metafile.outputs).map((output) => resolve(root, output)))
  return outputFiles
    .filter((output) => loaded.has(output.path))
    .reduce((sum, output) => sum + gzipped(output.contents), 0)
}

const sizes: Record<string, number> = {}
rmSync(work, { recursive: true, force: true })
mkdirSync(work)
try {
  for (const dialect of ["pg", "mysql", "sqlite", "mssql"]) {
    const path = join(work, `${dialect}.mjs`)
    writeFileSync(path, app(dialect, SELECT))
    const neutral = await whole(path, "neutral")
    await whole(path, "browser")
    sizes[dialect] = gzipped(neutral)
    sizes[`${dialect} first chunk`] = await firstChunk(path)
    console.log(
      `sumak/${dialect}: ${neutral.length} bytes minified, ${sizes[dialect]} gzipped, ${sizes[`${dialect} first chunk`]} in the first chunk`,
    )
  }
  const path = join(work, "sql-only.mjs")
  writeFileSync(path, app("pg", SELECT + WRITES))
  sizes["pg sql only"] = gzipped(await whole(path, "neutral"))
  console.log(`an app that only builds SQL (sumak/pg): ${sizes["pg sql only"]} gzipped`)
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
