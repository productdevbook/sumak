import { describe, expect, it } from "vitest"

import type { ExpressionNode, FunctionCallNode } from "../../src/ast/nodes.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { normalizeExpression } from "../../src/normalize/expression.ts"
import { jsonValue } from "../../src/pg.ts"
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

const bodyCol = column<unknown>("body")
const rawCol = column<string>("raw")

describe("JSON_VALUE — PG", () => {
  const db = sumak({ dialect: pgDialect(), schema })

  it("basic shape: JSON_VALUE(col, '$.path')", () => {
    const q = db
      .selectFrom("events")
      .select({ name: jsonValue(bodyCol, "$.name") })
      .toSQL()
    expect(q.sql).toContain(`JSON_VALUE("body", '$.name')`)
    // Path is inlined as a string literal, not parameterised — the
    // SQL standard expects an inline jsonpath here, not a parameter.
    expect(q.params).toEqual([])
  })

  it("nested path emits doubled-dot form unchanged", () => {
    const q = db
      .selectFrom("events")
      .select({ city: jsonValue(bodyCol, "$.address.city") })
      .toSQL()
    expect(q.sql).toContain(`JSON_VALUE("body", '$.address.city')`)
  })

  it("RETURNING type appends inside the parens", () => {
    const q = db
      .selectFrom("events")
      .select({ age: jsonValue(bodyCol, "$.age", { returning: "int" }) })
      .toSQL()
    expect(q.sql).toContain(`JSON_VALUE("body", '$.age' RETURNING int)`)
  })

  it("RETURNING numeric(10, 2) — precision/scale type", () => {
    const q = db
      .selectFrom("events")
      .select({
        balance: jsonValue(bodyCol, "$.balance", { returning: "numeric(10, 2)" }),
      })
      .toSQL()
    expect(q.sql).toContain(`JSON_VALUE("body", '$.balance' RETURNING numeric(10, 2))`)
  })

  it("RETURNING text", () => {
    const q = db
      .selectFrom("events")
      .select({ name: jsonValue(bodyCol, "$.name", { returning: "text" }) })
      .toSQL()
    expect(q.sql).toContain(`RETURNING text`)
  })

  it("works against a TEXT column carrying JSON-as-string", () => {
    const q = db
      .selectFrom("events")
      .select({ name: jsonValue(rawCol, "$.name") })
      .toSQL()
    expect(q.sql).toContain(`JSON_VALUE("raw", '$.name')`)
  })

  it("accepts a wrapped scalar literal as the json operand", () => {
    const q = db
      .selectFrom("events")
      .select({ k: jsonValue(val('{"a":1}'), "$.a") })
      .toSQL()
    // The document is a bound parameter; the jsonpath stays inline.
    expect(q.sql).toContain("JSON_VALUE(")
    expect(q.sql).toContain(`'$.a'`)
    expect(q.params).toEqual(['{"a":1}'])
  })
})

describe("JSON_VALUE — MySQL", () => {
  const db = sumak({ dialect: mysqlDialect(), schema })

  it("emits JSON_VALUE on MySQL with backtick quoting", () => {
    const q = db
      .selectFrom("events")
      .select({ name: jsonValue(bodyCol, "$.name") })
      .toSQL()
    expect(q.sql).toContain("JSON_VALUE(`body`, '$.name')")
  })

  it("RETURNING SIGNED works on MySQL", () => {
    const q = db
      .selectFrom("events")
      .select({ age: jsonValue(bodyCol, "$.age", { returning: "SIGNED" }) })
      .toSQL()
    expect(q.sql).toContain("RETURNING SIGNED")
  })

  it("RETURNING CHAR(50) on MySQL", () => {
    const q = db
      .selectFrom("events")
      .select({ name: jsonValue(bodyCol, "$.name", { returning: "CHAR(50)" }) })
      .toSQL()
    expect(q.sql).toContain("RETURNING CHAR(50)")
  })
})

describe("JSON_VALUE — MSSQL", () => {
  const db = sumak({ dialect: mssqlDialect(), schema })

  it("emits JSON_VALUE on MSSQL with [bracket] quoting", () => {
    const q = db
      .selectFrom("events")
      .select({ name: jsonValue(bodyCol, "$.name") })
      .toSQL()
    expect(q.sql).toContain("JSON_VALUE([body], N'$.name')")
  })

  it("RETURNING clause is refused on MSSQL — wrap with CAST instead", () => {
    expect(() =>
      db
        .selectFrom("events")
        .select({ age: jsonValue(bodyCol, "$.age", { returning: "int" }) })
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })

  it("MSSQL error message points at the CAST workaround", () => {
    try {
      db.selectFrom("events")
        .select({ age: jsonValue(bodyCol, "$.age", { returning: "int" }) })
        .toSQL()
      expect.fail("should have thrown")
    } catch (e) {
      const err = e as Error
      expect(err.message).toContain("JSON_VALUE")
      expect(err.message).toContain("CAST")
    }
  })
})

describe("JSON_VALUE — SQLite refuses", () => {
  const db = sumak({ dialect: sqliteDialect(), schema })

  it("throws UnsupportedDialectFeatureError on SQLite", () => {
    expect(() =>
      db
        .selectFrom("events")
        .select({ name: jsonValue(bodyCol, "$.name") })
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })

  it("error mentions JSON_VALUE so callers can grep the feature matrix", () => {
    try {
      db.selectFrom("events")
        .select({ name: jsonValue(bodyCol, "$.name") })
        .toSQL()
      expect.fail("should have thrown")
    } catch (e) {
      const err = e as Error
      expect(err.message).toContain("JSON_VALUE")
    }
  })

  it("RETURNING variant also throws on SQLite", () => {
    expect(() =>
      db
        .selectFrom("events")
        .select({ age: jsonValue(bodyCol, "$.age", { returning: "int" }) })
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })
})

describe("JSON_VALUE — security guards", () => {
  const db = sumak({ dialect: pgDialect(), schema })

  it("rejects an injection-shaped RETURNING type at print time", () => {
    expect(() =>
      db
        .selectFrom("events")
        .select({
          x: jsonValue(bodyCol, "$.x", { returning: "int); DROP TABLE users; --" }),
        })
        .toSQL(),
    ).toThrow()
  })

  it("rejects a RETURNING type with embedded quote", () => {
    expect(() =>
      db
        .selectFrom("events")
        .select({ x: jsonValue(bodyCol, "$.x", { returning: "int'" }) })
        .toSQL(),
    ).toThrow()
  })
})

describe("JSON_VALUE — AST normalize fingerprint distinguishes RETURNING type", () => {
  // Two equality predicates `a = 1` where `a` is JSON_VALUE(body, '$.x'
  // RETURNING int) and JSON_VALUE(body, '$.x' RETURNING text). The
  // normalizer dedupes structurally identical AND clauses via a
  // fingerprint; the two arms must NOT collapse because the SQL types
  // they coerce to differ. (CNF dedup is the only AST consumer of the
  // function_call fingerprint today.)
  const mkEq = (returningType?: string): ExpressionNode => {
    const fn: FunctionCallNode = {
      type: "function_call",
      name: "JSON_VALUE",
      args: [
        { type: "column_ref", column: "body" },
        { type: "literal", value: "$.x" },
      ],
    }
    if (returningType !== undefined) fn.returningType = returningType
    return { type: "binary_op", op: "=", left: fn, right: { type: "literal", value: 1 } }
  }

  it("AND of two JSON_VALUE calls with different RETURNING types does not dedupe", () => {
    const a = mkEq("int")
    const b = mkEq("text")
    const conj: ExpressionNode = { type: "binary_op", op: "AND", left: a, right: b }
    const out = normalizeExpression(conj)
    // Different RETURNING types → both arms survive.
    expect(out.type).toBe("binary_op")
    expect((out as { op: string }).op).toBe("AND")
  })

  it("AND of two identical JSON_VALUE(... RETURNING int) calls collapses", () => {
    const a = mkEq("int")
    const b = mkEq("int")
    const conj: ExpressionNode = { type: "binary_op", op: "AND", left: a, right: b }
    const out = normalizeExpression(conj)
    // Identical fingerprints → CNF dedup collapses to one binary_op.
    expect(out.type).toBe("binary_op")
    expect((out as { op: string }).op).toBe("=")
  })

  it("a JSON_VALUE call with RETURNING and one without are distinct", () => {
    const a = mkEq()
    const b = mkEq("int")
    const conj: ExpressionNode = { type: "binary_op", op: "AND", left: a, right: b }
    const out = normalizeExpression(conj)
    expect(out.type).toBe("binary_op")
    expect((out as { op: string }).op).toBe("AND")
  })
})
