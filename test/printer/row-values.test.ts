import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import {
  InvalidArgumentError,
  InvalidExpressionError,
  UnsupportedDialectFeatureError,
} from "../../src/errors.ts"
import { count, cube, rollup, tuple } from "../../src/pg.ts"
import { val } from "../../src/query/expression.ts"
import { sql } from "../../src/query/sql.ts"
import { bigint, integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: { t: { a: integer(), b: integer(), c: text(), n: bigint() } },
})
const dbs = {
  pg: sumak({ dialect: pgDialect(), schema }),
  mysql: sumak({ dialect: mysqlDialect(), schema }),
  mariadb: sumak({ dialect: mysqlDialect({ flavor: "mariadb", version: "10.11" }), schema }),
  sqlite: sumak({ dialect: sqliteDialect(), schema }),
  mssql: sumak({ dialect: mssqlDialect(), schema }),
}
type Engine = keyof typeof dbs
const compile = (engine: Engine, query: (db: any) => any) => query(dbs[engine]).toSQL()

const where = (engine: Engine, predicate: (t: any, db: any) => any) =>
  compile(engine, (db) =>
    db
      .selectFrom("t")
      .select("a")
      .where(({ t }: any) => predicate(t, db)),
  )
const FROM = "SELECT [a] FROM [t] WHERE "
const pair = (t: any) => tuple(t.a, t.b)

describe("tuple comparisons", () => {
  it("keep the row form where the database has row values", () => {
    const gt = (t: any) => pair(t).gt(tuple(val(1), val(2)))
    expect(where("pg", gt).sql).toBe('SELECT "a" FROM "t" WHERE (("a", "b") > ($1, $2))')
    expect(where("mysql", gt).sql).toBe("SELECT `a` FROM `t` WHERE ((`a`, `b`) > (?, ?))")
    expect(where("mariadb", gt).sql).toBe("SELECT `a` FROM `t` WHERE ((`a`, `b`) > (?, ?))")
    expect(where("sqlite", gt).sql).toBe('SELECT "a" FROM "t" WHERE (("a", "b") > (?, ?))')
  })

  it.each([["gt"], ["gte"], ["lt"], ["lte"]])("%s is written out on mssql", (method) => {
    const [op, strict] = { gt: [">", ">"], gte: [">=", ">"], lt: ["<", "<"], lte: ["<=", "<"] }[
      method
    ]!
    expect(
      where("mssql", (t) => pair(t)[method as "gt"](tuple(val(1), val(2)) as any)),
    ).toMatchObject({
      sql: `${FROM}([a] ${strict} @p0 OR ([a] = @p1 AND [b] ${op} @p2))`,
      params: [1, 1, 2],
    })
  })

  it("nests three columns", () => {
    const q = where("mssql", (t) => tuple(t.a, t.b, t.c).lte(tuple(val(1), val(2), val("x"))))
    expect(q.sql).toBe(
      `${FROM}([a] < @p0 OR ([a] = @p1 AND ([b] < @p2 OR ([b] = @p3 AND [c] <= @p4))))`,
    )
    expect(q.params).toEqual([1, 1, 2, 2, "x"])
  })

  it("writes = , <> and lists element by element", () => {
    expect(where("mssql", (t) => pair(t).eq(tuple(val(1), val(2))))).toMatchObject({
      sql: `${FROM}([a] = @p0 AND [b] = @p1)`,
      params: [1, 2],
    })
    expect(where("mssql", (t) => pair(t).neq(tuple(val(1), val(2)))).sql).toBe(
      `${FROM}([a] <> @p0 OR [b] <> @p1)`,
    )
    const rows = [
      [1, 2],
      [3, 4],
    ]
    expect(where("mssql", (t) => pair(t).in(rows as any))).toMatchObject({
      sql: `${FROM}(([a] = @p0 AND [b] = @p1) OR ([a] = @p2 AND [b] = @p3))`,
      params: [1, 2, 3, 4],
    })
    expect(where("mssql", (t) => pair(t).in(rows as any, { negate: true })).sql).toBe(
      `${FROM}(NOT (([a] = @p0 AND [b] = @p1) OR ([a] = @p2 AND [b] = @p3)))`,
    )
    expect(where("mssql", (t) => pair(t).in([])).sql).toBe(`${FROM}(1=0)`)
  })

  it("prints a list of rows on the other databases", () => {
    const list = (t: any) =>
      pair(t).in([
        [1, 2],
        [3, 4],
      ] as any)
    expect(where("pg", list)).toMatchObject({
      sql: 'SELECT "a" FROM "t" WHERE (("a", "b") IN (($1, $2), ($3, $4)))',
      params: [1, 2, 3, 4],
    })
    expect(where("sqlite", list).sql).toBe(
      'SELECT "a" FROM "t" WHERE (("a", "b") IN ((?, ?), (?, ?)))',
    )
    expect(() => where("pg", (t) => pair(t).in([1] as any))).toThrow(InvalidArgumentError)
  })

  it("gives each element the codec and the type of the column it is compared with", () => {
    const q = where("mssql", (t) => tuple(t.n, t.a).eq(tuple(val(1n as any), val(2)))) as any
    const single = where("mssql", (t) => t.n.eq(1n)) as any
    expect(q.params[0]).toEqual(single.params[0])
    expect(q.paramTypes?.[0]).toEqual(single.paramTypes?.[0])
  })

  it("stays a composite item of ROLLUP and CUBE on mssql", () => {
    const grouped = (item: (t: any) => any) =>
      compile("mssql", (db) =>
        db
          .selectFrom("t")
          .select({ n: count() })
          .groupBy(({ t }: any) => item(t)),
      ).sql
    expect(grouped((t) => rollup(pair(t), t.c))).toBe(
      "SELECT COUNT(*) AS [n] FROM [t] GROUP BY ROLLUP (([a], [b]), [c])",
    )
    expect(grouped((t) => cube(pair(t), t.c))).toBe(
      "SELECT COUNT(*) AS [n] FROM [t] GROUP BY CUBE (([a], [b]), [c])",
    )
    expect(() => grouped((t) => pair(t))).toThrow(/outside a comparison/)
  })

  it("refuses what cannot be written out", () => {
    const sub = (db: any) => db.selectFrom("t").select("a", "b")
    expect(() => where("mssql", (t, db) => pair(t).in(sub(db)))).toThrow(
      UnsupportedDialectFeatureError,
    )
    expect(() => where("mssql", (t) => pair(t).eq(val(1) as any))).toThrow(
      UnsupportedDialectFeatureError,
    )
    expect(() => where("mssql", (t) => pair(t).isNull())).toThrow(/outside a comparison/)
    expect(() =>
      compile("mssql", (db) => db.selectFrom("t").select(({ t }: any) => ({ p: pair(t) }))),
    ).toThrow(/outside a comparison/)
    expect(() => where("mssql", (t) => pair(t).eq(tuple(val(1)) as any))).toThrow(
      /tuple of 2 is compared with a tuple of 1/,
    )
    expect(() => where("mssql", (t) => pair(t).gt(tuple(sql`rand()`, val(1)) as any))).toThrow(
      InvalidExpressionError,
    )
    expect(() => where("mssql", (t) => pair(t).gt(tuple(val(1), sql`rand()`) as any))).not.toThrow()
    expect(() => where("mssql", (t) => tuple(t.a.gt(1), t.b).eq(tuple(t.b.gt(1), t.a)))).toThrow(
      /condition as a tuple element/,
    )
  })
})
