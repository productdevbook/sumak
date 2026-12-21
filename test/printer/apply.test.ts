import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { InvalidNodeError, UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { values } from "../../src/query/sources.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

type AnyDb = any

const schema = defineSchema({
  tables: {
    users: { id: integer().primaryKey(), name: text().notNull() },
    posts: { id: integer().primaryKey(), userId: integer().notNull(), title: text().notNull() },
  },
})

const pg: AnyDb = sumak({ dialect: pgDialect(), schema })
const mysql: AnyDb = sumak({ dialect: mysqlDialect(), schema })
const mssql: AnyDb = sumak({ dialect: mssqlDialect(), schema })

const latest =
  (db: AnyDb) =>
  ({ users }: AnyDb) =>
    db
      .selectFrom("posts")
      .select("title")
      .where(({ posts }: AnyDb) => posts.userId.eq(users.id))
      .orderBy("id", "DESC")
      .limit(1)
      .as("latest")

const SUBQUERY =
  "(SELECT TOP (@p0) [title] FROM [posts] WHERE ([userId] = [users].[id]) ORDER BY [id] DESC) AS [latest]"

const over = (db: AnyDb, method: string, on?: unknown) =>
  db.selectFrom("users")[method](latest(db), on).select("name", "title").toSQL().sql

describe("lateral joins", () => {
  it.each([
    ["innerJoinLateral", "CROSS APPLY"],
    ["crossJoinLateral", "CROSS APPLY"],
    ["leftJoinLateral", "OUTER APPLY"],
  ])("%s prints %s on SQL Server", (method, apply) => {
    expect(over(mssql, method)).toBe(`SELECT [name], [title] FROM [users] ${apply} ${SUBQUERY}`)
  })

  it.each([
    ["innerJoinLateral", "INNER"],
    ["leftJoinLateral", "LEFT"],
  ])("%s without a condition is ON TRUE on PostgreSQL and MySQL", (method, join) => {
    expect(over(pg, method)).toBe(
      `SELECT "name", "title" FROM "users" ${join} JOIN LATERAL (SELECT "title" FROM "posts" WHERE ("userId" = "users"."id") ORDER BY "id" DESC LIMIT $1) AS "latest" ON TRUE`,
    )
    expect(over(mysql, method)).toContain(` ${join} JOIN LATERAL (`)
    expect(over(mysql, method)).toMatch(/AS `latest` ON TRUE$/)
  })

  it("SQL Server takes a condition that is true and refuses any other", () => {
    const expected = `SELECT [name], [title] FROM [users] CROSS APPLY ${SUBQUERY}`
    expect(over(mssql, "innerJoinLateral", () => sql`true`)).toBe(expected)
    expect(over(mssql, "innerJoinLateral", () => sql` TRUE `)).toBe(expected)
    const node = mssql.selectFrom("users").innerJoinLateral(latest(mssql)).select("name").build()
    expect(node.joins[0].on).toEqual({ type: "literal", value: true })
    for (const on of [
      ({ latest: l }: AnyDb) => l.title.eq("x"),
      () => sql`1 = 1`,
      () => sql`false`,
    ]) {
      const run = () => over(mssql, "leftJoinLateral", on)
      expect(run).toThrow(UnsupportedDialectFeatureError)
      expect(run).toThrow("move the join condition into the lateral subquery's WHERE")
    }
  })

  it("an ordinary join still needs its condition", () => {
    expect(() => pg.selectFrom("users").innerJoin("posts").select("name").toSQL()).toThrow()
    const { on: _on, ...join } = pg
      .selectFrom("users")
      .innerJoin("posts", ({ users, posts }: AnyDb) => posts.userId.eq(users.id))
      .build().joins[0]
    const node = { ...pg.selectFrom("users").select("name").build(), joins: [join] }
    expect(() => mssql.compile(node)).toThrow(InvalidNodeError)
  })

  it("SQL Server refuses a subquery column without a name, and a RIGHT or FULL lateral join", () => {
    const node = mssql.selectFrom("users").innerJoinLateral(latest(mssql)).select("name").build()
    const join = node.joins[0]
    const unnamed = {
      ...join,
      table: {
        ...join.table,
        query: {
          ...join.table.query,
          columns: [{ type: "cast", expr: { type: "column_ref", column: "id" }, dataType: "text" }],
        },
      },
    }
    expect(() => mssql.compile({ ...node, joins: [unnamed] })).toThrow(
      "a lateral subquery with a column that has no name",
    )
    for (const joinType of ["RIGHT", "FULL"]) {
      expect(() => mssql.compile({ ...node, joins: [{ ...join, joinType }] })).toThrow(
        `${joinType} JOIN LATERAL is not supported in mssql`,
      )
    }
  })

  it("applies a VALUES list", () => {
    const q = mssql
      .selectFrom("users")
      .crossJoinLateral(() => values("v", [{ n: 1 }, { n: 2 }]))
      .select("name", "n")
      .toSQL()
    expect(q.sql).toBe(
      "SELECT [name], [n] FROM [users] CROSS APPLY (VALUES (@p0), (@p1)) AS [v] ([n])",
    )
    expect(q.params).toEqual([1, 2])
  })

  it("MariaDB and SQLite still refuse", () => {
    const mariadb = sumak({ dialect: mysqlDialect({ flavor: "mariadb" }), schema })
    const sqlite = sumak({ dialect: sqliteDialect(), schema })
    expect(() => over(mariadb, "innerJoinLateral")).toThrow("LATERAL JOIN is not supported")
    expect(() => over(sqlite, "innerJoinLateral")).toThrow("LATERAL JOIN is not supported")
  })
})
