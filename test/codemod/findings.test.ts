import { describe, expect, it } from "vitest"

import { notesOf, rewrite, rewriteFile } from "./rewrite.ts"

const PG = `import { pgDialect } from "sumak/pg"`
const MYSQL = `import { mysqlDialect } from "sumak/mysql"`

describe("changes that are reported and not made", () => {
  it.each<[what: string, code: string, notes: string[]]>([
    [
      "queryLimit()",
      `import { queryLimit } from "sumak"
queryLimit({ maxRows: 10 })`,
      ["2 #querylimit-limits-the-statement-only"],
    ],
    [
      "softDelete() and caslAuthz()",
      `import * as s from "sumak"
s.softDelete({ tables: ["users"] })
s.caslAuthz({ ability, subjects })`,
      ["2 #pipeline-and-plugins", "3 #pipeline-and-plugins"],
    ],
    [
      "a sink of debugLogger()",
      `import { debugLogger } from "sumak"
debugLogger({ sink })
debugLogger({ sink, params: "show" })`,
      ["2 #logs-events-and-opentelemetry"],
    ],
    [
      "dbSystem that is no text",
      `import { createOtelListener } from "sumak/otel"
createOtelListener({ tracer, dbSystem: system })`,
      ["2 #logs-events-and-opentelemetry", "2 #logs-events-and-opentelemetry"],
    ],
    [
      "a before-hook",
      `import { db } from "./db.ts"
db.hook("select:before", log)
db.hook("query:after", log)
app.hook("render:before", log)`,
      ["2 #pipeline-and-plugins"],
    ],
    [
      "a WHERE that filters nothing",
      `import { sql } from "sumak"
db.update("users").set({ a: 1 }).where(sql\`TRUE\`).exec()
db.deleteFrom("users").where(sql\`1 = 1\`).exec()
db.deleteFrom("users").where(sql\`a = 1\`).exec()`,
      ["2 #pipeline-and-plugins", "3 #pipeline-and-plugins"],
    ],
    [
      "options that are gone",
      `import type { NormalizeOptions } from "sumak"
const options = { deduplicatePredicates: true, simplifyNegation: false }
const driver = { captureTransactions: true }`,
      ["2 #pipeline-and-plugins", "2 #pipeline-and-plugins", "3 #drivers-and-transactions"],
    ],
    [
      "the codes of a database",
      `if (error.code === "23505" || "ER_DUP_ENTRY" == error?.code) retry()
switch (error.code) {
  case "SQLITE_BUSY":
    break
  case "ENOENT":
    break
}
const other = error.code === "ERR_ASSERTION" || error.name === "23505"`,
      ["1 #database-errors", "3 #database-errors"],
    ],
    [
      "RangeError and TypeError of the builders",
      `import { sumak } from "sumak"
const range = error instanceof RangeError
const other = error instanceof SyntaxError`,
      ["2 #errors"],
    ],
    [
      "the constructors of the error classes",
      `import { EmptyQueryError } from "sumak"
throw new EmptyQueryError("x")`,
      ["2 #errors"],
    ],
    [
      "a driver without capabilities",
      `import type { Driver } from "sumak"
export const driver: Driver = {
  query,
  execute: async () => ({ affected: 0 }),
}
export const ready: Driver = { capabilities, query, execute }`,
      ["2 #driver-capabilities"],
    ],
    [
      "a stream on a pgDriver() without a cursor",
      `import { pgDriver } from "sumak/drivers/pg"
const driver = pgDriver(pool)
for await (const row of db.selectFrom("t").selectAll().stream()) use(row)`,
      ["3 #streams"],
    ],
    [
      "an object or an array in sql",
      `import { sql } from "sumak"
sql\`SELECT \${{ a: 1 }}, \${[1, 2]}, \${3}\`
other\`SELECT \${[1]}\``,
      ["2 #queries-and-printing"],
    ],
    [
      "different set operators in one chain",
      `db.selectFrom("a").selectAll().union(b).except(c)
db.selectFrom("a").selectAll().union(b).union(c)`,
      ["1 #queries-and-printing"],
    ],
    [
      "cursor() with orderBy()",
      `db.selectFrom("a").selectAll().orderBy("id").cursor(options)`,
      ["1 #queries-and-printing"],
    ],
    [
      "INSERT ... VALUES after WITH on MySQL",
      `${MYSQL}
db.insertInto("a").with("c", c).values({ id: 1 })
db.insertInto("a").with("c", c).fromSelect(c)`,
      ["2 #queries-and-printing"],
    ],
    ["cube() on SQLite", `import { cube } from "sumak/sqlite"`, ["1 #queries-and-printing"]],
    [
      "MERGE ... RETURNING on PostgreSQL",
      `${PG}
db.mergeInto("a").using("b", "s", on).whenMatched().delete().returning("id")`,
      ["2 #dialect-versions"],
    ],
    [
      "functions of a newer server",
      `import { anyValue, sum } from "sumak/pg"
import { greatest } from "sumak/mssql"`,
      ["1 #dialect-versions", "2 #dialect-versions"],
    ],
    [
      "the outer instance in its own transaction",
      `await db.transaction(async (trx) => {
  await trx.selectFrom("a").selectAll().many()
  await db.selectFrom("a").selectAll().many()
})
await db.transaction(async (db) => db.selectFrom("a").selectAll().many())`,
      ["3 #drivers-and-transactions"],
    ],
    [
      "a second binding of a name it reads",
      `import { sumak } from "sumak"
const make = (sumak: Factory) => sumak({ rules: [] })`,
      ["1 #entries-and-names"],
    ],
  ])("%s", (_, code, notes) => {
    expect(notesOf(code)).toEqual(notes)
    expect(rewriteFile(code)).toBe(code)
  })

  it("columns whose values are read another way", () => {
    const schema = `import { bigint, date, defineSchema, jsonb, text, timestamp } from "sumak"
export const schema = defineSchema({
  tables: {
    users: {
      visits: bigint(),
      born: date(),
      name: text().check(({ name }) => name.neq(""), { name: "named" }),
      settings: jsonb(),
      seen: timestamp(),
    },
    "audit.log": { settings: text() },
  },
})
`
    const { files, places } = rewrite({
      "a.ts": `${MYSQL}
db.insertInto("users").values({ settings: JSON.stringify(settings), name: JSON.stringify(name) })
db.update("audit.log").set({ settings: JSON.stringify(settings) }).allRows()
`,
      "schema.ts": schema,
    })
    expect(places).toEqual([
      "a.ts:2 #values-in-and-out",
      "schema.ts:2 #namespaces",
      "schema.ts:5 #values-in-and-out",
      "schema.ts:6 #values-in-and-out",
      "schema.ts:7 #named-column-checks",
      "schema.ts:9 #mysql-sqlite-and-sql-server-types",
    ])
    expect(files["schema.ts"]).toBe(schema)
  })

  it("nothing in code that needs no change", () => {
    expect(
      notesOf(`import { sql, sumak } from "sumak"
import { pgDriver } from "sumak/drivers/pg"
import { pgDialect, sum } from "sumak/pg"
export const db = sumak({ dialect: pgDialect(), driver: pgDriver(pool, { cursor: Cursor }), schema })
export const rows = db.selectFrom("a").select("id").where(({ a }) => a.id.eq(1)).stream()
`),
    ).toEqual([])
  })
})
