import { resolve } from "node:path"

import { build } from "esbuild"
import { describe, expect, it } from "vitest"

import { FEATURES } from "../src/dialect/features.ts"
import type { SQLDialect } from "../src/types.ts"

const app = (dialect: SQLDialect, body: string): string => `
import { defineSchema, integer, softDelete, sumak, text } from "./src/index.ts"
import { ${dialect}Dialect } from "./src/${dialect}.ts"

const schema = defineSchema({ tables: { users: { id: integer().primaryKey(), name: text().notNull() } } })
const dialect = ${dialect}Dialect()
${body}`

const SELECT = `
console.log(sumak({ dialect, schema }).selectFrom("users").select("id").toSQL().sql)`

async function bundle(source: string): Promise<string> {
  const { outputFiles } = await build({
    stdin: { contents: source, resolveDir: resolve("."), loader: "ts", sourcefile: "app.ts" },
    bundle: true,
    format: "esm",
    platform: "neutral",
    minify: true,
    write: false,
    logLevel: "error",
  })
  return outputFiles[0]!.text
}

/** A text of `src/plugin/soft-delete.ts`. */
const DEFAULT_COLUMN = "deleted_at"

describe("what an application bundles", () => {
  it("holds the messages of the features its own database refuses", async () => {
    const pg = await bundle(app("pg", SELECT))
    const sqlite = await bundle(app("sqlite", SELECT))
    const { RETURNING_UPDATE, ANY_VALUE_FN, GROUPING_SETS, VACUUM_STMT } = FEATURES
    expect(pg).toContain(ANY_VALUE_FN.hint)
    for (const { hint } of [RETURNING_UPDATE, GROUPING_SETS, VACUUM_STMT]) {
      expect(pg).not.toContain(hint)
    }
    expect(sqlite).toContain(GROUPING_SETS.hint)
  })

  it("holds MERGE and the cast types of a database that has them", async () => {
    const texts = Object.fromEntries(
      await Promise.all(
        (["pg", "mysql", "sqlite", "mssql"] as const).map(async (dialect) => [
          dialect,
          await bundle(app(dialect, SELECT)),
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

  it("holds the column types of its own database only", async () => {
    const pg = await bundle(app("pg", SELECT))
    const mssql = await bundle(app("mssql", SELECT))
    expect(mssql).toContain("SQL Server has no interval type")
    for (const text of ["SQL Server", "MySQL", "SQLite"]) {
      expect(pg).not.toContain(`${text} has no interval type`)
    }
  })

  it("holds the softDelete plugin only when the application uses it", async () => {
    const without = await bundle(app("pg", SELECT))
    const using = await bundle(
      app(
        "pg",
        SELECT.replace(
          "schema })",
          'schema, plugins: [softDelete({ tables: ["users"], column: "name" })] })',
        ),
      ),
    )
    expect(using).toContain(DEFAULT_COLUMN)
    expect(without).not.toContain(DEFAULT_COLUMN)
  })
})
