import { describe, expect, it } from "vitest"

import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { jsonb, serial } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({ tables: { docs: { id: serial().primaryKey(), data: jsonb() } } })

describe("JSON path operators", () => {
  const pg = sumak({ dialect: pgDialect(), schema })

  it("atPath is #> with a path array", () => {
    const q = pg
      .selectFrom("docs")
      .select(({ docs }) => ({ v: docs.data.atPath("a.b") }))
      .toSQL()
    expect(q.sql).toBe('SELECT "data"#>\'{a,b}\' AS "v" FROM "docs"')
    expect(q.params).toEqual([])
  })

  it("textPath is #>> and reads as text", () => {
    const q = pg
      .selectFrom("docs")
      .select(({ docs }) => ({ v: docs.data.textPath("a.b") }))
      .toSQL()
    expect(q.sql).toBe('SELECT "data"#>>\'{a,b}\' AS "v" FROM "docs"')
  })

  it("chains after a key step", () => {
    const q = pg
      .selectFrom("docs")
      .select(({ docs }) => ({ v: docs.data.at("a").textPath("b.c") }))
      .toSQL()
    expect(q.sql).toContain("->'a'#>>'{b,c}'")
  })

  it("a numeric key is an array index, a string key an object key", () => {
    const index = pg
      .selectFrom("docs")
      .select(({ docs }) => ({ v: docs.data.at("0") }))
      .toSQL()
    expect(index.sql).toBe('SELECT "data"->0 AS "v" FROM "docs"')
    const key = pg
      .selectFrom("docs")
      .select(({ docs }) => ({ v: docs.data.at("name") }))
      .toSQL()
    expect(key.sql).toBe('SELECT "data"->\'name\' AS "v" FROM "docs"')
  })

  it("chains key steps and reads text with ->>", () => {
    const nested = pg
      .selectFrom("docs")
      .select(({ docs }) => ({ v: docs.data.at("address").at("city") }))
      .toSQL()
    expect(nested.sql).toBe('SELECT "data"->\'address\'->\'city\' AS "v" FROM "docs"')
    const text = pg
      .selectFrom("docs")
      .select(({ docs }) => ({ v: docs.data.text("name") }))
      .toSQL()
    expect(text.sql).toBe('SELECT "data"->>\'name\' AS "v" FROM "docs"')
  })

  it("MySQL refuses the path operators", () => {
    const my = sumak({ dialect: mysqlDialect(), schema })
    expect(() =>
      my
        .selectFrom("docs")
        .select(({ docs }) => ({ v: docs.data.atPath("a.b") }))
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })
})
