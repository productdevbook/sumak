import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { jsonExists } from "../../src/pg.ts"
import { column, val } from "../../src/query/expression.ts"
import { jsonb, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    events: {
      id: serial().primaryKey(),
      body: jsonb(),
      raw: text().notNull(),
    },
  },
})

const bodyCol = column<object>("body")
const rawCol = column<string>("raw")

describe("JSON_EXISTS — PG", () => {
  const db = sumak({ dialect: pgDialect({ version: 17 }), schema })

  it("basic shape: JSON_EXISTS(col, '$.path')", () => {
    const q = db
      .selectFrom("events")
      .select({ has: jsonExists(bodyCol, "$.email") })
      .toSQL()
    expect(q.sql).toContain(`JSON_EXISTS("body", '$.email')`)
    // Path is inlined as a string literal, not parameterised — the
    // SQL standard expects an inline jsonpath here, not a parameter.
    expect(q.params).toEqual([])
  })

  it("nested path", () => {
    const q = db
      .selectFrom("events")
      .select({ has: jsonExists(bodyCol, "$.address.city") })
      .toSQL()
    expect(q.sql).toContain(`JSON_EXISTS("body", '$.address.city')`)
  })

  it("array element path", () => {
    const q = db
      .selectFrom("events")
      .select({ has: jsonExists(bodyCol, "$.tags[0]") })
      .toSQL()
    expect(q.sql).toContain(`JSON_EXISTS("body", '$.tags[0]')`)
  })

  it("works in WHERE as a boolean predicate", () => {
    const q = db
      .selectFrom("events")
      .select("id")
      .where(() => jsonExists(bodyCol, "$.email"))
      .toSQL()
    expect(q.sql).toContain(`WHERE JSON_EXISTS("body", '$.email')`)
  })

  it("works against a TEXT column carrying JSON-as-string", () => {
    const q = db
      .selectFrom("events")
      .select({ has: jsonExists(rawCol, "$.x") })
      .toSQL()
    expect(q.sql).toContain(`JSON_EXISTS("raw", '$.x')`)
  })

  it("accepts a wrapped scalar literal as the json operand", () => {
    const q = db
      .selectFrom("events")
      .select({ k: jsonExists(val('{"a":1}'), "$.a") })
      .toSQL()
    // The document is a bound parameter; the jsonpath stays inline.
    expect(q.sql).toContain("JSON_EXISTS(")
    expect(q.sql).toContain(`'$.a'`)
    expect(q.params).toEqual(['{"a":1}'])
  })
})

describe("JSON_EXISTS — MSSQL", () => {
  const db = sumak({ dialect: mssqlDialect({ version: 2022 }), schema })

  it("emits JSON_PATH_EXISTS(...) = 1, since T-SQL has no JSON_EXISTS", () => {
    const q = db
      .selectFrom("events")
      .select({ has: jsonExists(bodyCol, "$.email") })
      .toSQL()
    expect(q.sql).toContain("(JSON_PATH_EXISTS([body], N'$.email') = 1)")
  })
})

describe("JSON_EXISTS — MySQL", () => {
  const db = sumak({ dialect: mysqlDialect(), schema })

  it("emits JSON_CONTAINS_PATH(doc, 'one', path)", () => {
    const q = db
      .selectFrom("events")
      .select({ has: jsonExists(bodyCol, "$.email") })
      .toSQL()
    expect(q.sql).toContain("JSON_CONTAINS_PATH(`body`, 'one', '$.email')")
  })
})

describe("JSON_EXISTS — SQLite", () => {
  const db = sumak({ dialect: sqliteDialect(), schema })

  it("emits json_type(doc, path) IS NOT NULL", () => {
    const q = db
      .selectFrom("events")
      .select({ has: jsonExists(bodyCol, "$.email") })
      .toSQL()
    expect(q.sql).toContain(`(json_type("body", '$.email') IS NOT NULL)`)
  })
})
