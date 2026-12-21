import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { InvalidExpressionError, UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { count, jsonBuildObject, max } from "../../src/mssql.ts"
import { expr, scalar } from "../../src/query/expression.ts"
import { integer, json } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const db = sumak({
  dialect: mssqlDialect(),
  schema: defineSchema({ tables: { t: { id: integer().notNull(), d: json<any>() } } }),
}) as any
const DOC = "CASE WHEN ISJSON([d]) = 1 THEN [d] END"
const JSON_TEXT = `CASE [type] WHEN 0 THEN N'null' WHEN 1 THEN N'"' + STRING_ESCAPE([value], 'json') + N'"' ELSE [value] END`
const read = (value: (d: any) => any): string => {
  const { sql } = db
    .selectFrom("t")
    .select(({ t }: any) => ({ v: value(t.d) }))
    .toSQL()
  return sql.replace(/^SELECT /, "").replace(/ AS \[v\] FROM \[t\]$/, "")
}

describe("JSON access on SQL Server", () => {
  it("reads one key", () => {
    expect(read((d) => d.text("name"))).toBe(
      `(SELECT [value] FROM OPENJSON(${DOC}) WHERE [key] = N'name')`,
    )
    expect(read((d) => d.at("name"))).toBe(
      `(SELECT ${JSON_TEXT} FROM OPENJSON(${DOC}) WHERE [key] = N'name')`,
    )
  })

  it("makes one path of a chain", () => {
    const nested = `(SELECT [value] FROM OPENJSON(${DOC}, N'$."a"') WHERE [key] = N'b')`
    expect(read((d) => d.at("a").text("b"))).toBe(nested)
    expect(read((d) => d.textPath("a.b"))).toBe(nested)
    expect(read((d) => d.at("a").at("c d").at("2").text("b"))).toBe(
      `(SELECT [value] FROM OPENJSON(${DOC}, N'$."a"."c d"[2]') WHERE [key] = N'b')`,
    )
  })

  it("matches a step of digits in an array only", () => {
    expect(read((d) => d.at("a").text("01"))).toBe(
      `(SELECT [value] FROM OPENJSON(${DOC}, N'$."a"') WHERE [key] = N'1' AND LEFT(JSON_QUERY(${DOC}, N'$."a"'), 1) = N'[')`,
    )
    expect(read((d) => d.text("0"))).toBe(
      `(SELECT [value] FROM OPENJSON(${DOC}) WHERE [key] = N'0' AND LEFT(JSON_QUERY(${DOC}, N'$'), 1) = N'[')`,
    )
  })

  it("takes digits in atPath and textPath for an index or a member, as #> does", () => {
    expect(read((d) => d.textPath("a.0"))).toBe(
      `(SELECT [value] FROM OPENJSON(${DOC}, N'$."a"') WHERE [key] = N'0')`,
    )
    expect(read((d) => d.textPath("a.0.b"))).toBe(
      `(SELECT [value] FROM OPENJSON(COALESCE(JSON_QUERY(${DOC}, N'$."a"[0]'), JSON_QUERY(${DOC}, N'$."a"."0"'))) WHERE [key] = N'b')`,
    )
    expect(() => read((d) => d.textPath("a.-1"))).toThrow(UnsupportedDialectFeatureError)
  })

  it("escapes quotes and backslashes in keys", () => {
    expect(read((d) => d.text("a'b"))).toBe(
      `(SELECT [value] FROM OPENJSON(${DOC}) WHERE [key] = N'a''b')`,
    )
    expect(read((d) => d.at(`x"' OR 1=1 --`).at("b\\").text("k"))).toBe(
      `(SELECT [value] FROM OPENJSON(${DOC}, N'$."x\\"'' OR 1=1 --"."b\\\\"') WHERE [key] = N'k')`,
    )
    expect(read((d) => d.at("a\tb").text("k"))).toContain("N'$.\"a\\tb\"'")
  })

  it("refuses GROUP BY, aggregates and OUTPUT, where a subquery cannot stand", () => {
    const q = db.selectFrom("t")
    expect(() =>
      q
        .select({ n: count() })
        .groupBy(({ t }: any) => t.d.text("a"))
        .toSQL(),
    ).toThrow(/GROUP BY/)
    expect(() => q.select(({ t }: any) => ({ m: max(t.d.text("a")) })).toSQL()).toThrow(/MAX\(\)/i)
    expect(() =>
      q.select(({ t }: any) => ({ m: count().filter(t.d.text("a").eq("x")) })).toSQL(),
    ).toThrow(/COUNT\(\)/i)
    expect(() =>
      db
        .insertInto("t")
        .values({ id: 1 })
        .returning(({ t }: any) => ({ v: t.d.text("a") }))
        .toSQL(),
    ).toThrow(/OUTPUT/)
  })

  it("refuses JSON inside jsonBuildObject(), which would write it as a string", () => {
    const db2022 = sumak({
      dialect: mssqlDialect({ version: 2022 }),
      schema: defineSchema({ tables: { t: { d: json<any>() } } }),
    }) as any
    const build = (value: (d: any) => any) =>
      db2022
        .selectFrom("t")
        .select(({ t }: any) => ({ v: jsonBuildObject({ a: value(t.d) }) }))
        .toSQL().sql
    expect(() => build((d) => d.at("o"))).toThrow(/as a string/)
    expect(() => build((d) => d.atPath("o.p"))).toThrow(/as a string/)
    expect(build((d) => d.text("s"))).toContain(": (SELECT [value] FROM OPENJSON(")
  })

  it("allows it in WHERE and ORDER BY of a grouped query's subquery", () => {
    const inner = db
      .selectFrom("t")
      .select("id")
      .where(({ t }: any) => t.d.text("a").eq("x"))
      .orderBy(({ t }: any) => t.d.text("b").asc())
      .limit(1)
    expect(() =>
      db
        .selectFrom("t")
        .select({ m: max(expr(scalar(inner)) as any) })
        .toSQL(),
    ).not.toThrow()
  })

  it("refuses a step after text(), a key that ends in a space and a document it cannot repeat", () => {
    expect(() => read((d) => d.text("a").at("b"))).toThrow(InvalidExpressionError)
    expect(() => read((d) => d.text("a "))).toThrow(/ends in a space/)
    expect(() => read(() => expr(scalar(db.selectFrom("t").select("d")) as any).at("a"))).toThrow(
      InvalidExpressionError,
    )
  })
})
