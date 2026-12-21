import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { InvalidQueryError, UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { sum } from "../../src/pg.ts"
import { multiTenant } from "../../src/plugin/factories.ts"
import { sql } from "../../src/query/sql.ts"
import { integer } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    t: { id: integer().notNull(), score: integer(), orgId: integer().name("org_id") },
    plain: { id: integer().notNull() },
  },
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

const top = (db: any) =>
  db
    .selectFrom("t")
    .select("id")
    .orderBy(({ t }: any) => t.score.desc())
    .limit(10, { withTies: true })

describe("limit() with ties", () => {
  it("prints the native form on pg, mariadb and mssql", () => {
    expect(compile("pg", top).sql).toBe(
      'SELECT "id" FROM "t" ORDER BY "score" DESC FETCH FIRST $1 ROWS WITH TIES',
    )
    expect(compile("mariadb", top).sql).toBe(
      "SELECT `id` FROM `t` ORDER BY `score` DESC FETCH FIRST ? ROWS WITH TIES",
    )
    expect(compile("mssql", top).sql).toBe(
      "SELECT TOP (@p0) WITH TIES [id] FROM [t] ORDER BY [score] DESC",
    )
  })

  it("ranks a derived table on mysql and sqlite", () => {
    expect(compile("mysql", top).sql).toBe(
      "SELECT `id` FROM (SELECT `id`, RANK() OVER (ORDER BY `score` DESC) AS `sumak_rank` FROM `t`) AS `sumak_d` WHERE (`sumak_rank` <= ?) ORDER BY `sumak_rank` ASC",
    )
    expect(compile("sqlite", top).sql).toBe(
      'SELECT "id" FROM (SELECT "id", RANK() OVER (ORDER BY "score" DESC) AS "sumak_rank" FROM "t") AS "sumak_d" WHERE ("sumak_rank" <= ?) ORDER BY "sumak_rank" ASC',
    )
  })

  it("puts the offset in front on pg and mariadb and refuses it elsewhere", () => {
    const paged = (db: any) => top(db).offset(5)
    expect(compile("pg", paged).sql).toBe(
      'SELECT "id" FROM "t" ORDER BY "score" DESC OFFSET $1 ROWS FETCH NEXT $2 ROWS WITH TIES',
    )
    expect(compile("mariadb", paged).sql).toMatch(/ OFFSET \? ROWS FETCH NEXT \? ROWS WITH TIES$/)
    for (const engine of ["mssql", "mysql", "sqlite"] as const) {
      expect(() => compile(engine, paged)).toThrow(UnsupportedDialectFeatureError)
    }
  })

  it("keeps WHERE, GROUP BY, HAVING and the CTEs, and sorts by the output's expression", () => {
    const query = (db: any) =>
      db
        .with(
          "c",
          db
            .selectFrom("t")
            .select("id", "score")
            .where(({ t }: any) => t.id.gt(1)),
        )
        .selectFrom("c")
        .select(({ c }: any) => ({ id: c.id, total: sum(c.score) }))
        .where(({ c }: any) => c.id.gt(2))
        .groupBy("id")
        .having(({ c }: any) => sum(c.score).gt(3))
        .orderBy("total", "DESC", "FIRST")
        .limit(4, { withTies: true })
    expect(compile("mysql", query)).toMatchObject({
      sql: "WITH `c` AS (SELECT `id`, `score` FROM `t` WHERE (`id` > ?)) SELECT `id`, `total` FROM (SELECT `id` AS `id`, SUM(`score`) AS `total`, RANK() OVER (ORDER BY SUM(`score`) IS NULL DESC, SUM(`score`) DESC) AS `sumak_rank` FROM `c` WHERE (`id` > ?) GROUP BY `id` HAVING (SUM(`score`) > ?)) AS `sumak_d` WHERE (`sumak_rank` <= ?) ORDER BY `sumak_rank` ASC",
      params: [1, 2, 3, 4],
    })
  })

  it("throws without an order and with a lock", () => {
    for (const engine of Object.keys(dbs) as Engine[]) {
      expect(() => compile(engine, (db) => top(db).clearOrderBy())).toThrow(InvalidQueryError)
      expect(() => compile(engine, (db) => top(db).lock({ mode: "update" }))).toThrow(
        InvalidQueryError,
      )
    }
  })

  it("throws where the derived table would change the rows or has no names", () => {
    for (const engine of ["mysql", "sqlite"] as const) {
      expect(() => compile(engine, (db) => top(db).distinct())).toThrow(/WITH TIES with DISTINCT/)
      expect(() => compile(engine, (db) => top(db).union(db.selectFrom("t").select("id")))).toThrow(
        /WITH TIES with a set operation/,
      )
      expect(() =>
        compile(engine, (db) =>
          db.selectFrom("plain").selectAll().orderBy("id").limit(1, { withTies: true }),
        ),
      ).toThrow(/list the columns/)
      expect(() =>
        compile(engine, (db) => top(db).select(({ t }: any) => ({ sumak_rank: t.score }))),
      ).toThrow(/sumak_rank/)
    }
    expect(() => compile("mssql", (db) => top(db).union(db.selectFrom("t").select("id")))).toThrow(
      /WITH TIES with a set operation/,
    )
  })

  it("throws for a column position, which RANK() would take for a constant", () => {
    for (const position of [sql.lit(1), sql`1`]) {
      const query = (db: any) =>
        db
          .selectFrom("t")
          .select("id")
          .orderBy(() => position)
          .limit(1, { withTies: true })
      for (const engine of ["mysql", "sqlite"] as const) {
        expect(() => compile(engine, query)).toThrow(/a column position/)
      }
      expect(compile("pg", query).sql).toBe(
        'SELECT "id" FROM "t" ORDER BY 1 ASC FETCH FIRST $1 ROWS WITH TIES',
      )
    }
  })

  it("is dropped by a later limit() and by clearLimit()", () => {
    expect(compile("pg", (db) => top(db).limit(3)).sql).toBe(
      'SELECT "id" FROM "t" ORDER BY "score" DESC LIMIT $1',
    )
    expect(compile("pg", (db) => top(db).clearLimit()).sql).toBe(
      'SELECT "id" FROM "t" ORDER BY "score" DESC',
    )
  })

  it("filters the tenant inside the derived table", () => {
    const db = sumak({
      dialect: sqliteDialect(),
      schema,
      plugins: [multiTenant({ tables: ["t"], column: "orgId", tenantId: () => 7 } as any)],
    })
    expect(top(db).toSQL()).toMatchObject({
      sql: 'SELECT "id" FROM (SELECT "id", RANK() OVER (ORDER BY "score" DESC) AS "sumak_rank" FROM "t" WHERE ("org_id" = ?)) AS "sumak_d" WHERE ("sumak_rank" <= ?) ORDER BY "sumak_rank" ASC',
      params: [7, 10],
    })
  })

  it("runs selectAll() of a table with a renamed column, which is printed as a list", () => {
    const query = (db: any) =>
      db.selectFrom("t").selectAll().orderBy("score").limit(1, { withTies: true })
    expect(compile("sqlite", query).sql).toBe(
      'SELECT "id", "score", "orgId" FROM (SELECT "t"."id", "t"."score", "t"."org_id" AS "orgId", RANK() OVER (ORDER BY "t"."score" ASC) AS "sumak_rank" FROM "t") AS "sumak_d" WHERE ("sumak_rank" <= ?) ORDER BY "sumak_rank" ASC',
    )
  })

  it("selects a renamed column by its alias", () => {
    const query = (db: any) =>
      db.selectFrom("t").select("orgId").orderBy("score").limit(2, { withTies: true })
    expect(compile("sqlite", query).sql).toBe(
      'SELECT "orgId" FROM (SELECT "org_id" AS "orgId", RANK() OVER (ORDER BY "score" ASC) AS "sumak_rank" FROM "t") AS "sumak_d" WHERE ("sumak_rank" <= ?) ORDER BY "sumak_rank" ASC',
    )
  })
})
