import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

import { build } from "esbuild"
import type { OutputFile } from "esbuild"
import { afterAll, describe, expect, it } from "vitest"

import { FEATURES } from "../src/dialect/features.ts"
import type { SQLDialect } from "../src/types.ts"

const dir = mkdtempSync(join(tmpdir(), "sumak-bundle-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const app = (dialect: SQLDialect, body: string): string => `
import { defineSchema, integer, softDelete, sumak, text } from "./src/index.ts"
import { ${dialect}Dialect } from "./src/${dialect}.ts"
import { mockDriver } from "./test/helpers/driver.ts"

const schema = defineSchema({ tables: { users: { id: integer().primaryKey(), name: text().notNull() } } })
const dialect = ${dialect}Dialect()
${body}`

const SELECT = `
console.log(sumak({ dialect, schema }).selectFrom("users").select("id").toSQL().sql)`

const COPY = `
const sent = []
const driver = mockDriver("pg", {
  connection: "single",
  query: async () => [],
  execute: async (sql) => {
    sent.push(sql)
    return { affected: 2 }
  },
})
const db = sumak({ dialect, schema, driver })
const people = [{ id: 1, name: "Ada" }, { id: 2, name: "Bob" }]
const written = await db.copyInto("users", people)
let refused
try {
  await db.copyInto("users", 5)
} catch (error) {
  refused = error.code
}
console.log(JSON.stringify({ written, sent, refused }))`

const LOST = `
const driver = mockDriver("pg", {
  connection: "single",
  query: async () => [],
  execute: async () => ({ affected: 1 }),
})
const db = sumak({ dialect, schema, driver })
let read = 0
const rows = {
  *[Symbol.iterator]() {
    read++
    yield { id: 1, name: "Ada" }
  },
}
const error = await db.copyInto("users", rows).catch((e) => e)
const { code, name, message, cause } = error
console.log(JSON.stringify({ code, name, message, cause: cause.code, read }))`

async function bundle(source: string, splitting = false): Promise<OutputFile[]> {
  const { outputFiles } = await build({
    stdin: { contents: source, resolveDir: resolve("."), loader: "ts", sourcefile: "app.ts" },
    bundle: true,
    format: "esm",
    platform: "neutral",
    minify: true,
    splitting,
    outdir: join(dir, splitting ? "split" : "whole"),
    outExtension: { ".js": ".mjs" },
    write: false,
    logLevel: "error",
  })
  return outputFiles
}

/** Runs the file of `files` that is the application, with the others next to it. */
function run(files: readonly OutputFile[], entry: OutputFile): string {
  mkdirSync(dirname(entry.path), { recursive: true })
  for (const { path, contents } of files) writeFileSync(path, contents)
  const { status, stdout, stderr } = spawnSync(process.execPath, [entry.path], { encoding: "utf8" })
  expect(status, stderr).toBe(0)
  return stdout.trim()
}

/** A text of `src/query/copy-rows.ts`. */
const SOURCE_REFUSED = "db.copyInto() takes an iterable"
/** A text of `src/plugin/soft-delete.ts`. */
const DEFAULT_COLUMN = "deleted_at"

describe("what an application bundles", () => {
  it("holds the messages of the features its own database refuses", async () => {
    const [pg] = await bundle(app("pg", SELECT))
    const [sqlite] = await bundle(app("sqlite", SELECT))
    const { RETURNING_UPDATE, ANY_VALUE_FN, GROUPING_SETS, VACUUM_STMT } = FEATURES
    expect(pg!.text).toContain(ANY_VALUE_FN.hint)
    for (const { hint } of [RETURNING_UPDATE, GROUPING_SETS, VACUUM_STMT]) {
      expect(pg!.text).not.toContain(hint)
    }
    expect(sqlite!.text).toContain(GROUPING_SETS.hint)
  })

  it("holds MERGE and the cast types of a database that has them", async () => {
    const texts = Object.fromEntries(
      await Promise.all(
        (["pg", "mysql", "sqlite", "mssql"] as const).map(async (dialect) => [
          dialect,
          (await bundle(app(dialect, SELECT)))[0]!.text,
        ]),
      ),
    ) as Record<SQLDialect, string>
    const having = (part: string): string[] =>
      Object.keys(texts).filter((dialect) => texts[dialect as SQLDialect].includes(part))
    expect(having("WHEN NOT MATCHED BY SOURCE")).toEqual(["pg", "mssql"])
    expect(having("FOR SYSTEM_TIME CONTAINED IN")).toEqual(["mssql"])
    expect(having("CHAR(36)")).toEqual(["mysql"])
    expect(having("FROM unnest(")).toEqual(["pg"])
  })

  it("holds the softDelete plugin only when the application uses it", async () => {
    const [without] = await bundle(app("pg", SELECT))
    const [using] = await bundle(
      app(
        "pg",
        SELECT.replace(
          "schema })",
          'schema, plugins: [softDelete({ tables: ["users"], column: "name" })] })',
        ),
      ),
    )
    expect(using!.text).toContain(DEFAULT_COLUMN)
    expect(without!.text).not.toContain(DEFAULT_COLUMN)
  })
})

describe("db.copyInto(), whose code loads with the first call", () => {
  const expected = JSON.stringify({
    written: { rows: 2, method: "insert" },
    sent: ['INSERT INTO "users" ("id", "name") VALUES ($1, $2), ($3, $4)'],
    refused: "SUMAK_ARG_INVALID",
  })

  it("is a chunk of its own when the bundler splits", async () => {
    const files = await bundle(app("pg", COPY), true)
    const entry = files.find(({ path }) => path.endsWith("stdin.mjs"))!
    expect(files.filter(({ text }) => text.includes(SOURCE_REFUSED))).toHaveLength(1)
    expect(entry.text).not.toContain(SOURCE_REFUSED)
    expect(run(files, entry)).toBe(expected)
  })

  it("says what is wrong when its chunk was not deployed", async () => {
    const files = await bundle(app("pg", LOST), true)
    const entry = files.find(({ path }) => path.endsWith("stdin.mjs"))!
    const chunk = files.find(({ text }) => text.includes(SOURCE_REFUSED))!
    rmSync(chunk.path, { force: true })
    const deployed = files.filter((file) => file !== chunk)
    expect(JSON.parse(run(deployed, entry))).toEqual({
      code: "SUMAK_CONFIG_INVALID",
      name: "InvalidConfigError",
      message:
        "db.copyInto() could not load its code, which a bundler that splits the code writes to a file of its own; deploy every file of the bundle. No row was read.",
      cause: "ERR_MODULE_NOT_FOUND",
      read: 0,
    })
  })

  it("is in the one file when it does not", async () => {
    const files = await bundle(app("pg", COPY))
    expect(files).toHaveLength(1)
    expect(files[0]!.text).toContain(SOURCE_REFUSED)
    expect(run(files, files[0]!)).toBe(expected)
  })
})
