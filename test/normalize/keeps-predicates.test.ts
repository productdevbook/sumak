import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import { exists } from "../../src/query/expression.ts"
import { count } from "../../src/query/functions.ts"
import { sql } from "../../src/query/sql.ts"
import { boolean, integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import type { SQLDialect } from "../../src/types.ts"

const schema = defineSchema({
  tables: {
    users: { id: serial().primaryKey(), name: text(), age: integer(), active: boolean() },
    posts: { id: serial().primaryKey(), user_id: integer(), views: integer() },
  },
})

const on = (dialect: Dialect<SQLDialect>) => sumak({ dialect, schema })
const dbs = {
  pg: on(pgDialect()),
  mysql: on(mysqlDialect()),
  sqlite: on(sqliteDialect()),
  mssql: on(mssqlDialect()),
}

describe("normalisation keeps predicates that differ only in values", () => {
  it.each([
    ["pg", 'SELECT "id" FROM "users" WHERE ((age > $1) AND (age > $2))'],
    ["mysql", "SELECT `id` FROM `users` WHERE ((age > ?) AND (age > ?))"],
    ["sqlite", 'SELECT "id" FROM "users" WHERE ((age > ?) AND (age > ?))'],
    ["mssql", "SELECT [id] FROM [users] WHERE ((age > @p0) AND (age > @p1))"],
  ] as const)("SELECT with two sql fragments on %s", (dialect, expected) => {
    const q = dbs[dialect]
      .selectFrom("users")
      .select("id")
      .where(sql`age > ${1}`)
      .where(sql`age > ${5}`)
      .toSQL()
    expect(q).toEqual({ sql: expected, params: [1, 5] })
  })

  it.each([
    ["pg", 'UPDATE "users" SET "active" = $1 WHERE ((age > $2) AND (age > $3))'],
    ["mysql", "UPDATE `users` SET `active` = ? WHERE ((age > ?) AND (age > ?))"],
    ["sqlite", 'UPDATE "users" SET "active" = ? WHERE ((age > ?) AND (age > ?))'],
    ["mssql", "UPDATE [users] SET [active] = @p0 WHERE ((age > @p1) AND (age > @p2))"],
  ] as const)("UPDATE with two sql fragments on %s", (dialect, expected) => {
    const q = dbs[dialect]
      .update("users")
      .set({ active: false })
      .where(sql`age > ${1}`)
      .where(sql`age > ${5}`)
      .toSQL()
    expect(q).toEqual({ sql: expected, params: [dialect === "sqlite" ? 0 : false, 1, 5] })
  })

  it.each([
    ["pg", 'DELETE FROM "users" WHERE ((age > $1) AND (age > $2))'],
    ["mysql", "DELETE FROM `users` WHERE ((age > ?) AND (age > ?))"],
    ["sqlite", 'DELETE FROM "users" WHERE ((age > ?) AND (age > ?))'],
    ["mssql", "DELETE FROM [users] WHERE ((age > @p0) AND (age > @p1))"],
  ] as const)("DELETE with two sql fragments on %s", (dialect, expected) => {
    const q = dbs[dialect]
      .deleteFrom("users")
      .where(sql`age > ${1}`)
      .where(sql`age > ${5}`)
      .toSQL()
    expect(q).toEqual({ sql: expected, params: [1, 5] })
  })

  it.each([
    [
      "pg",
      'SELECT "id" FROM "users" WHERE ((EXISTS (SELECT "id" FROM "posts" WHERE ("user_id" = $1))) AND (EXISTS (SELECT "views" FROM "posts" WHERE ("user_id" = $2))))',
    ],
    [
      "mysql",
      "SELECT `id` FROM `users` WHERE ((EXISTS (SELECT `id` FROM `posts` WHERE (`user_id` = ?))) AND (EXISTS (SELECT `views` FROM `posts` WHERE (`user_id` = ?))))",
    ],
    [
      "sqlite",
      'SELECT "id" FROM "users" WHERE ((EXISTS (SELECT "id" FROM "posts" WHERE ("user_id" = ?))) AND (EXISTS (SELECT "views" FROM "posts" WHERE ("user_id" = ?))))',
    ],
    [
      "mssql",
      "SELECT [id] FROM [users] WHERE ((EXISTS (SELECT [id] FROM [posts] WHERE ([user_id] = @p0))) AND (EXISTS (SELECT [views] FROM [posts] WHERE ([user_id] = @p1))))",
    ],
  ] as const)("two exists() over different subqueries on %s", (dialect, expected) => {
    const db = dbs[dialect]
    const q = db
      .selectFrom("users")
      .select("id")
      .where(() =>
        exists(
          db
            .selectFrom("posts")
            .select("id")
            .where(({ posts }) => posts.user_id.eq(1)),
        ),
      )
      .where(() =>
        exists(
          db
            .selectFrom("posts")
            .select("views")
            .where(({ posts }) => posts.user_id.eq(1)),
        ),
      )
      .toSQL()
    expect(q).toEqual({ sql: expected, params: [1, 1] })
  })

  it.each([
    [
      "pg",
      'SELECT "user_id" FROM "posts" GROUP BY "user_id" HAVING ((COUNT(*) FILTER (WHERE ("views" > $1)) > $2) AND (COUNT(*) FILTER (WHERE ("views" > $3)) > $4))',
    ],
    [
      "sqlite",
      'SELECT "user_id" FROM "posts" GROUP BY "user_id" HAVING ((COUNT(*) FILTER (WHERE ("views" > ?)) > ?) AND (COUNT(*) FILTER (WHERE ("views" > ?)) > ?))',
    ],
  ] as const)("two FILTERed aggregates in HAVING on %s", (dialect, expected) => {
    const q = dbs[dialect]
      .selectFrom("posts")
      .select("user_id")
      .groupBy("user_id")
      .having(({ posts }) => count().filter(posts.views.gt(1)).gt(0))
      .having(({ posts }) => count().filter(posts.views.gt(5)).gt(0))
      .toSQL()
    expect(q).toEqual({ sql: expected, params: [1, 0, 5, 0] })
  })
})
