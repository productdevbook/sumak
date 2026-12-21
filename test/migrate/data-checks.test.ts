import { describe, expect, it } from "vitest"

import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { assertDataFits } from "../../src/migrate/data-checks.ts"
import type { SchemaLike } from "../../src/migrate/diff.ts"
import { planMigration } from "../../src/migrate/runner.ts"
import type { MigrationOptions } from "../../src/migrate/runner.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { namedEnum } from "../../src/schema/named-enum.ts"
import type { IndexDef } from "../../src/schema/table.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"
import { mockDriver } from "../helpers/driver.ts"

const dialects = {
  pg: () => pgDialect(),
  mysql: () => mysqlDialect(),
  sqlite: () => sqliteDialect(),
} as const

let limits: (number | undefined)[] = []

/** The SELECTs a plan sends before its first statement. */
const probes = async (
  dialect: keyof typeof dialects,
  before: SchemaLike,
  after: SchemaLike,
  opts: MigrationOptions = {},
): Promise<string[]> => {
  const sent: string[] = []
  limits = []
  const driver = mockDriver(dialect, {
    connection: "single",
    async query(statement, _params, options) {
      sent.push(statement)
      limits.push(options?.timeoutMs)
      return []
    },
    async execute() {
      return { affected: 0 }
    },
  })
  const db = sumak({
    dialect: dialects[dialect](),
    schema: defineSchema({ tables: {} }),
    driver,
    defaults: { timeoutMs: 5000 },
  })
  const plan = planMigration(db, before, after, { allowDestructive: true, ...opts })
  expect(plan.steps.length).toBeGreaterThan(0)
  await assertDataFits(db, plan.nodes, opts.searchPath)
  return sent
}

const id = integer().primaryKey()
const table = (indexes: IndexDef[] = []) =>
  defineTable("t", { id, a: text() }, { indexes } as never)
const unique = (extra: Partial<IndexDef> = {}): IndexDef => ({
  name: "t_ix",
  columns: ["a"],
  unique: true,
  ...extra,
})
const duplicates = (from: string, where = "") =>
  `SELECT count(*) AS n FROM (SELECT 1 AS one FROM ${from} WHERE "a" IS NOT NULL${where} GROUP BY "a" HAVING count(*) > 1) AS d`

describe("the rows a plan reads first", () => {
  it("are those of the old name when SQLite renames a table and rebuilds it", async () => {
    expect(
      await probes(
        "sqlite",
        { old: { id, a: text() } },
        { t: { id, a: text().notNull() } },
        { renames: { tables: { old: "t" } } },
      ),
    ).toEqual(['SELECT count(*) AS n FROM "old" WHERE "a" IS NULL'])
  })

  it("are counted without the time limit of a query", async () => {
    await probes("pg", { t: table() }, { t: table([unique()]) })
    expect(limits).toHaveLength(1)
    expect(limits[0] ?? 0).toBe(0)
  })

  it("are in the search_path schema for plain columns", async () => {
    expect(
      await probes("pg", { t: table() }, { t: table([unique()]) }, { searchPath: "app" }),
    ).toEqual([duplicates('"app"."t"')])
  })

  it("are filtered by the WHERE of a partial index", async () => {
    const after = { t: table([unique({ where: "a <> 'x'" })]) }
    expect(await probes("pg", { t: table() }, after)).toEqual([
      duplicates('"t"', " AND (a <> 'x')"),
    ])
  })

  it("are not read through a WHERE that only the search_path resolves", async () => {
    const after = { t: table([unique({ where: "a <> own_function()" })]) }
    expect(await probes("pg", { t: table() }, after, { searchPath: "app" })).toEqual([])
  })

  it("are not read through a WHERE that can name the new table", async () => {
    const after = { t: table([unique({ where: "t.a <> 'x'" })]) }
    const renames = { tables: { old: "t" } }
    expect(await probes("pg", { old: { id, a: text() } }, after, { renames })).toEqual([])
  })

  it("are not read through a WHERE that can use an enum value the plan adds", async () => {
    const make = (values: [string, ...string[]], indexes: IndexDef[]) => {
      const status = namedEnum("status", values)
      return defineSchema({
        tables: {
          t: defineTable("t", { id, a: text(), s: status.column() }, { indexes } as never),
        },
        enums: [status],
      })
    }
    const after = make(["open", "closed"], [unique({ where: "s = 'closed'" })])
    expect(await probes("pg", make(["open"], []), after)).toEqual([])
  })

  it("are not grouped by the array of a MySQL multi-valued index", async () => {
    const expression = sql`CAST(a->'$.z' AS UNSIGNED ARRAY)`
    const after = { t: table([unique({ columns: [{ expression }] })]) }
    expect(await probes("mysql", { t: table() }, after)).toEqual([])
  })
})
