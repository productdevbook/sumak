import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { text, serial } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({ tables: { t: { s: text() } } })
const dbs = {
  pg: sumak({ dialect: pgDialect(), schema }),
  mysql: sumak({ dialect: mysqlDialect(), schema }),
  mariadb: sumak({ dialect: mysqlDialect({ flavor: "mariadb", version: "10.11" }), schema }),
  sqlite: sumak({ dialect: sqliteDialect(), schema }),
  mssql: sumak({ dialect: mssqlDialect(), schema }),
}
type Engine = keyof typeof dbs
const compile = (engine: Engine, query: (db: any) => any) => query(dbs[engine]).toSQL()

const where = (engine: Engine, opts: object) =>
  compile(engine, (db) =>
    db
      .selectFrom("t")
      .select("s")
      .where(({ t }: any) => t.s.like("Al%", { insensitive: true, ...opts })),
  )

describe("like() with insensitive", () => {
  it("is ILIKE on pg and LIKE on both sides lower-cased on mysql, mariadb and mssql", () => {
    expect(where("pg", {}).sql).toBe('SELECT "s" FROM "t" WHERE ("s" ILIKE $1)')
    expect(where("mysql", {}).sql).toBe("SELECT `s` FROM `t` WHERE (LOWER(`s`) LIKE LOWER(?))")
    expect(where("mariadb", {}).sql).toBe("SELECT `s` FROM `t` WHERE (LOWER(`s`) LIKE LOWER(?))")
    expect(where("mssql", {})).toMatchObject({
      sql: "SELECT [s] FROM [t] WHERE (LOWER([s]) LIKE LOWER(@p0))",
      params: ["Al%"],
    })
  })

  it("negates and keeps the escape", () => {
    const opts = { negate: true, escape: "!" }
    expect(where("pg", opts).sql).toBe(`SELECT "s" FROM "t" WHERE ("s" NOT ILIKE $1 ESCAPE '!')`)
    expect(where("mysql", opts).sql).toBe(
      "SELECT `s` FROM `t` WHERE (LOWER(`s`) NOT LIKE LOWER(?) ESCAPE '!')",
    )
    expect(where("mssql", opts).sql).toBe(
      "SELECT [s] FROM [t] WHERE (LOWER([s]) NOT LIKE LOWER(@p0) ESCAPE N'!')",
    )
  })

  it("refuses an escape that has a case where the pattern is lower-cased", () => {
    for (const engine of ["mysql", "mariadb", "mssql"] as const) {
      expect(() => where(engine, { escape: "E" })).toThrow(UnsupportedDialectFeatureError)
      expect(() => where(engine, { escape: "e" })).toThrow(/without case/)
    }
    expect(() => where("pg", { escape: "E" })).not.toThrow()
  })

  it("points at like() on sqlite", () => {
    expect(() => where("sqlite", {})).toThrow(/like\(\), which already ignores ASCII case/)
  })
})

describe("ILIKE per dialect", () => {
  it("MySQL: ILIKE is LIKE on both sides lower-cased", () => {
    const db = sumak({
      dialect: mysqlDialect(),
      schema: defineSchema({
        tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
      }),
    })
    expect(
      db
        .selectFrom("users")
        .where(({ users }) => users.name.like("%alice%", { insensitive: true }))
        .select("id")
        .toSQL().sql,
    ).toBe("SELECT `id` FROM `users` WHERE (LOWER(`name`) LIKE LOWER(?))")
  })

  it("SQLite: ILIKE throws (LIKE is ASCII case-insensitive by default)", () => {
    const db = sumak({
      dialect: sqliteDialect(),
      schema: defineSchema({
        tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
      }),
    })
    expect(() =>
      db
        .selectFrom("users")
        .where(({ users }) => users.name.like("%alice%", { insensitive: true }))
        .select("id")
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })

  it("MSSQL: ILIKE is LIKE on both sides lower-cased", () => {
    const db = sumak({
      dialect: mssqlDialect(),
      schema: defineSchema({
        tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
      }),
    })
    expect(
      db
        .selectFrom("users")
        .where(({ users }) => users.name.like("%alice%", { insensitive: true }))
        .select("id")
        .toSQL().sql,
    ).toBe("SELECT [id] FROM [users] WHERE (LOWER([name]) LIKE LOWER(@p0))")
  })

  it("PG: ILIKE works natively", () => {
    const db = sumak({
      dialect: pgDialect(),
      schema: defineSchema({
        tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
      }),
    })
    const r = db
      .selectFrom("users")
      .where(({ users }) => users.name.like("%alice%", { insensitive: true }))
      .select("id")
      .toSQL()
    expect(r.sql).toContain("ILIKE")
  })
})
