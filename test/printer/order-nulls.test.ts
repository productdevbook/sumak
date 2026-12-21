import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import {
  InvalidExpressionError,
  InvalidQueryError,
  UnsupportedDialectFeatureError,
} from "../../src/errors.ts"
import { avg, rowNumber, stringAgg, sum, upper } from "../../src/pg.ts"
import { scalar } from "../../src/query/expression.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({ tables: { t: { id: integer().notNull(), x: integer(), s: text() } } })
const dbs = {
  pg: sumak({ dialect: pgDialect(), schema }),
  mysql: sumak({ dialect: mysqlDialect(), schema }),
  mariadb: sumak({ dialect: mysqlDialect({ flavor: "mariadb", version: "10.11" }), schema }),
  sqlite: sumak({ dialect: sqliteDialect(), schema }),
  mssql: sumak({ dialect: mssqlDialect(), schema }),
}
type Engine = keyof typeof dbs
const compile = (engine: Engine, query: (db: any) => any) => query(dbs[engine]).toSQL()

const KEYS = {
  "ASC FIRST": (x: any) => x.asc().nullsFirst(),
  "ASC LAST": (x: any) => x.asc().nullsLast(),
  "DESC FIRST": (x: any) => x.desc().nullsFirst(),
  "DESC LAST": (x: any) => x.desc().nullsLast(),
}
type Key = keyof typeof KEYS

const PRINTED: Record<Engine, Record<Key, string>> = {
  pg: {
    "ASC FIRST": '"x" ASC NULLS FIRST',
    "ASC LAST": '"x" ASC NULLS LAST',
    "DESC FIRST": '"x" DESC NULLS FIRST',
    "DESC LAST": '"x" DESC NULLS LAST',
  },
  sqlite: {
    "ASC FIRST": '"x" ASC NULLS FIRST',
    "ASC LAST": '"x" ASC NULLS LAST',
    "DESC FIRST": '"x" DESC NULLS FIRST',
    "DESC LAST": '"x" DESC NULLS LAST',
  },
  mysql: {
    "ASC FIRST": "`x` ASC",
    "ASC LAST": "`x` IS NULL, `x` ASC",
    "DESC FIRST": "`x` IS NULL DESC, `x` DESC",
    "DESC LAST": "`x` DESC",
  },
  mariadb: {
    "ASC FIRST": "`x` ASC",
    "ASC LAST": "`x` IS NULL, `x` ASC",
    "DESC FIRST": "`x` IS NULL DESC, `x` DESC",
    "DESC LAST": "`x` DESC",
  },
  mssql: {
    "ASC FIRST": "[x] ASC",
    "ASC LAST": "CASE WHEN [x] IS NULL THEN 1 ELSE 0 END, [x] ASC",
    "DESC FIRST": "CASE WHEN [x] IS NULL THEN 1 ELSE 0 END DESC, [x] DESC",
    "DESC LAST": "[x] DESC",
  },
}

const matrix = (Object.keys(dbs) as Engine[]).flatMap((engine) =>
  (Object.keys(KEYS) as Key[]).map((key) => [engine, key] as const),
)

describe("NULLS FIRST / LAST", () => {
  it.each(matrix)("%s prints %s in SELECT, OVER and an ordered aggregate", (engine, key) => {
    const printed = PRINTED[engine][key]
    const order = (t: any) => KEYS[key](t.x)
    expect(
      compile(engine, (db) =>
        db
          .selectFrom("t")
          .select("x")
          .orderBy(({ t }: any) => order(t)),
      ).sql,
    ).toMatch(new RegExp(` ORDER BY ${printed.replace(/[$()*+?.[\]\\^{|}]/g, "\\$&")}$`))
    expect(
      compile(engine, (db) =>
        db
          .selectFrom("t")
          .select(({ t }: any) => ({ n: rowNumber().over({ orderBy: [order(t)] }) })),
      ).sql,
    ).toContain(`OVER (ORDER BY ${printed}) `)
    expect(
      compile(engine, (db) =>
        db.selectFrom("t").select(({ t }: any) => ({ n: stringAgg(t.s, ",").orderBy(order(t)) })),
      ).sql,
    ).toContain(
      `ORDER BY ${printed}${engine === "mysql" || engine === "mariadb" ? " SEPARATOR" : ")"}`,
    )
  })

  it("covers UPDATE and DELETE with ORDER BY on MySQL", () => {
    const update = compile("mysql", (db) =>
      db
        .update("t")
        .set({ s: "a" })
        .allRows()
        .orderBy(({ t }: any) => t.x.asc().nullsLast())
        .limit(1),
    )
    expect(update.sql).toBe("UPDATE `t` SET `s` = ? ORDER BY `x` IS NULL, `x` ASC LIMIT ?")
    const remove = compile("mysql", (db) =>
      db
        .deleteFrom("t")
        .allRows()
        .orderBy(({ t }: any) => t.x.desc().nullsFirst())
        .limit(1),
    )
    expect(remove.sql).toBe("DELETE FROM `t` ORDER BY `x` IS NULL DESC, `x` DESC LIMIT ?")
  })

  it("writes the parameters of the key twice, in printed order", () => {
    const query = (db: any) =>
      db
        .selectFrom("t")
        .select("id")
        .where(({ t }: any) => t.id.gt(1))
        .orderBy(({ t }: any) => t.x.add(5).asc().nullsLast())
        .limit(3)
    expect(compile("mysql", query)).toMatchObject({
      sql: "SELECT `id` FROM `t` WHERE (`id` > ?) ORDER BY (`x` + ?) IS NULL, (`x` + ?) ASC LIMIT ?",
      params: [1, 5, 5, 3],
    })
    expect(compile("mssql", query)).toMatchObject({
      sql: "SELECT TOP (@p0) [id] FROM [t] WHERE ([id] > @p1) ORDER BY CASE WHEN ([x] + @p2) IS NULL THEN 1 ELSE 0 END, ([x] + @p3) ASC",
      params: [3, 1, 5, 5],
    })
  })

  it("replaces an output alias by its expression", () => {
    const query = (db: any) =>
      db
        .selectFrom("t")
        .select(({ t }: any) => ({ id: t.id, x: sum(t.x) }))
        .groupBy("id")
        .orderBy("x", "DESC", "FIRST")
    expect(compile("mysql", query).sql).toBe(
      "SELECT `id` AS `id`, SUM(`x`) AS `x` FROM `t` GROUP BY `id` ORDER BY SUM(`x`) IS NULL DESC, SUM(`x`) DESC",
    )
    expect(compile("mssql", query).sql).toBe(
      "SELECT [id] AS [id], SUM([x]) AS [x] FROM [t] GROUP BY [id] ORDER BY CASE WHEN SUM([x]) IS NULL THEN 1 ELSE 0 END DESC, SUM([x]) DESC",
    )
  })

  it.each(["mysql", "mariadb", "mssql"] as const)(
    "%s refuses a key it would have to compute twice",
    (engine) => {
      expect(() =>
        compile(engine, (db) =>
          db
            .selectFrom("t")
            .select("id")
            .orderBy(() => sql`random()`.asc().nullsLast()),
        ),
      ).toThrow(InvalidExpressionError)
      expect(() =>
        compile(engine, (db) =>
          db
            .selectFrom("t")
            .select("id")
            .orderBy(() => scalar(db.selectFrom("t").select("x")).asc().nullsLast()),
        ),
      ).toThrow(/written more than once/)
    },
  )

  it.each(["mysql", "mariadb", "mssql"] as const)(
    "%s refuses a RANGE frame with an offset",
    (engine) => {
      const query = (nulls: (x: any) => any, frame: any) => (db: any) =>
        db
          .selectFrom("t")
          .select(({ t }: any) => ({ a: avg(t.x).over({ orderBy: [nulls(t.x)], frame }) }))
      const offset = {
        kind: "RANGE",
        start: { type: "preceding", value: 2 },
        end: { type: "current_row" },
      }
      const running = {
        kind: "RANGE",
        start: { type: "unbounded_preceding" },
        end: { type: "current_row" },
      }
      expect(() => compile(engine, query(KEYS["ASC LAST"], offset))).toThrow(
        /RANGE frame with an offset/,
      )
      expect(() => compile(engine, query(KEYS["ASC FIRST"], offset))).not.toThrow()
      expect(() => compile(engine, query(KEYS["ASC LAST"], running))).not.toThrow()
    },
  )

  it("mssql refuses the emulated key where only output columns sort", () => {
    const distinct = (key: Key) => (db: any) =>
      db
        .selectFrom("t")
        .distinct()
        .select("x")
        .orderBy(({ t }: any) => KEYS[key](t.x))
    expect(() => compile("mssql", distinct("ASC LAST"))).toThrow(/SELECT DISTINCT/)
    expect(compile("mssql", distinct("DESC LAST")).sql).toBe(
      "SELECT DISTINCT [x] FROM [t] ORDER BY [x] DESC",
    )
    const union = (key: Key) => (db: any) =>
      db
        .selectFrom("t")
        .select("x")
        .union(db.selectFrom("t").select("x"))
        .orderBy(({ t }: any) => KEYS[key](t.x))
    expect(() => compile("mssql", union("DESC FIRST"))).toThrow(/set operation/)
    expect(compile("mysql", union("DESC FIRST")).sql).toBe(
      "SELECT `x` FROM `t` UNION SELECT `x` FROM `t` ORDER BY `x` IS NULL DESC, `x` DESC",
    )
  })

  it("mssql refuses a condition as the key: it would lose the unknown", () => {
    expect(() =>
      compile("mssql", (db) =>
        db
          .selectFrom("t")
          .select("id")
          .orderBy(({ t }: any) => t.x.gt(1).asc().nullsLast()),
      ),
    ).toThrow(UnsupportedDialectFeatureError)
  })

  it("mysql refuses an expression key in SELECT DISTINCT, which it cannot sort by", () => {
    const query = (db: any) =>
      db
        .selectFrom("t")
        .distinct()
        .select(({ t }: any) => ({ u: upper(t.s) }))
        .orderBy(({ t }: any) => upper(t.s).asc().nullsLast())
    expect(() => compile("mysql", query)).toThrow(/SELECT DISTINCT/)
    expect(compile("mariadb", query).sql).toBe(
      "SELECT DISTINCT UPPER(`s`) AS `u` FROM `t` ORDER BY UPPER(`s`) IS NULL, UPPER(`s`) ASC",
    )
  })

  it("refuses a key that names two output columns", () => {
    expect(() =>
      compile("mysql", (db) =>
        db
          .selectFrom("t")
          .select("x")
          .select(({ t }: any) => ({ x: t.id }))
          .orderBy(({ t }: any) => t.x.asc().nullsLast()),
      ),
    ).toThrow(InvalidQueryError)
  })
})
