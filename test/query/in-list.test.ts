import { describe, expect, it } from "vitest"

import { col, fn, param } from "../../src/ast/expression.ts"
import { placeholder } from "../../src/builder/compiled.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { InvalidConfigError } from "../../src/errors.ts"
import { integer, text, serial } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { recordingDriver } from "../driver/recording-driver.ts"
import { pg, schema } from "./template-fixture.ts"

const db = sumak({ dialect: pgDialect(), schema, inList: "array" })
type Column = "id" | "age" | "big" | "email" | "mood" | "code" | "price" | "c" | "active" | "tags"
const where = (column: Column, values: readonly unknown[], negate = false, on: any = db) => {
  const q = on
    .selectFrom("users")
    .select("id")
    .where(({ users }: any) => users[column].in(values, { negate }))
    .toSQL()
  return [q.sql.slice(q.sql.indexOf("WHERE ") + 6), q.params]
}

describe('inList: "array"', () => {
  it("binds the list as one array of the column's type", () => {
    expect(where("id", [1, 2])).toEqual(['("id" = ANY($1::int4[]))', [[1, 2]]])
    expect(where("id", [1, 2], true)).toEqual(['("id" <> ALL($1::int4[]))', [[1, 2]]])
    expect(where("big", [1n])[0]).toBe('("big" = ANY($1::int8[]))')
    expect(where("email", ["a"])[0]).toBe('("email" = ANY($1::citext[]))')
    expect(where("mood", ["ok"])[0]).toBe('("mood" = ANY($1::mood[]))')
  })

  it("drops a length or a precision, which would cut the values", () => {
    expect(where("code", ["abc"])[0]).toBe('("code" = ANY($1::varchar[]))')
    expect(where("price", ["1.5"])[0]).toBe('("price" = ANY($1::numeric[]))')
    expect(where("c", ["ab"])[0]).toBe('("c" = ANY($1::bpchar[]))')
  })

  it("prints the same text for every length", () => {
    expect(where("id", [1])[0]).toBe(
      where(
        "id",
        Array.from({ length: 500 }, (_, i) => i),
      )[0],
    )
  })

  it("keeps the IS NULL split and binds an empty list", () => {
    expect(where("age", [1, null])).toEqual([
      '(("age" = ANY($1::int4[])) OR ("age" IS NULL))',
      [[1]],
    ])
    expect(where("age", [1, null], true)).toEqual([
      '(("age" <> ALL($1::int4[])) AND ("age" IS NOT NULL))',
      [[1]],
    ])
    expect(where("id", [])).toEqual(['("id" = ANY($1::int4[]))', [[]]])
  })

  it("keeps one parameter per value for expressions, placeholders and array columns", () => {
    const base = db.selectFrom("users").select("id").build()
    const values = [param(0, 1), fn("abs", [param(0, 2)])]
    const expr = col("id", "users")
    const mixed = db.compile({ ...base, where: { type: "in", expr, values, negated: false } })
    expect(mixed.sql).toContain("IN ($1, ABS($2)))")
    expect(where("id", [1, placeholder("x")])[0]).toBe('("id" IN ($1, $2))')
    expect(where("tags", [["a"]])[0]).toBe('("tags" IN ($1))')
    const q = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.age.add(1).in([1, 2]))
      .toSQL()
    expect(q.sql).toContain('(("age" + $1) IN ($2, $3))')
  })

  it("hides the list of a sensitive column from a log and shows the others", async () => {
    const hidden: (readonly number[])[] = []
    const secrets = sumak({
      dialect: pgDialect(),
      schema: defineSchema({
        tables: { people: { id: integer().primaryKey(), ssn: text().sensitive() } },
      }),
      inList: "array",
      driver: recordingDriver("single"),
      onQuery: (event) => {
        if (event.phase === "start") hidden.push(event.sensitiveParams)
      },
    })
    const people = secrets.selectFrom("people").select("id")
    await people
      .where(({ people: p }) => p.id.in([1, 2]))
      .where(({ people: p }) => p.ssn.in(["a"]))
      .many()
    expect(hidden).toEqual([[1]])
  })

  it("is off by default and has no effect on the other dialects", () => {
    expect(where("id", [1, 2], false, pg)[0]).toBe('("id" IN ($1, $2))')
    for (const [dialect, expected] of [
      [mysqlDialect(), "(`id` IN (?, ?))"],
      [sqliteDialect(), '("id" IN (?, ?))'],
      [mssqlDialect(), "([id] IN (@p0, @p1))"],
    ] as const) {
      const other = sumak({ dialect: dialect as never, schema, inList: "array" })
      expect(where("id", [1, 2], false, other)[0]).toBe(expected)
    }
  })

  it("refuses another value", () => {
    expect(() => sumak({ dialect: pgDialect(), schema, inList: "any" as never })).toThrow(
      InvalidConfigError,
    )
  })
})

describe("IN with null value split into (IN … OR IS NULL) for 3VL safety", () => {
  const db = sumak({
    dialect: pgDialect(),
    schema: defineSchema({ tables: { users: { id: serial().primaryKey(), name: text() } } }),
  })

  it("col.in([1, null, 2]) matches both values AND nulls", () => {
    const q = db
      .selectFrom("users")
      .where(({ users }) => users.id.in([1, null as any, 2]))
      .select("id")
      .toSQL()
    expect(q.sql).toContain("IN")
    expect(q.sql).toContain("IS NULL")
    // Non-null values are parameterized; null does not enter params.
    expect(q.params).toEqual([1, 2])
  })

  it("col.in([null]) — only null — reduces to `FALSE OR IS NULL`", () => {
    const q = db
      .selectFrom("users")
      .where(({ users }) => users.id.in([null as any]))
      .select("id")
      .toSQL()
    expect(q.sql).toContain("IS NULL")
    expect(q.params).toEqual([])
  })

  it("col.in([1, null], { negate: true }) → NOT IN (…) AND IS NOT NULL", () => {
    const q = db
      .selectFrom("users")
      .where(({ users }) => users.id.in([1, null as any], { negate: true }))
      .select("id")
      .toSQL()
    expect(q.sql).toContain("NOT IN")
    expect(q.sql).toContain("IS NOT NULL")
  })
})
