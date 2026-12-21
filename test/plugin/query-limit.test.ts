import Database from "better-sqlite3"
import { describe, expect, it } from "vitest"

import { compileDDL, ddl } from "../../src/ddl.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { count } from "../../src/pg.ts"
import { queryLimit } from "../../src/plugin/factories.ts"
import { QueryLimitPlugin } from "../../src/plugin/query-limit.ts"
import { exists, scalar } from "../../src/query/expression.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

describe("QueryLimitPlugin", () => {
  it("adds default LIMIT 1000 to SELECT without LIMIT", () => {
    const db = sumak({
      dialect: pgDialect(),
      plugins: [new QueryLimitPlugin()],
      schema: defineSchema({
        tables: {
          users: { id: serial().primaryKey(), name: text().notNull() },
        },
      }),
    })
    const q = db.selectFrom("users").select("id").toSQL()
    expect(q.sql).toContain("LIMIT $1")
    expect(q.params).toEqual([1000])
  })

  it("custom maxRows", () => {
    const db = sumak({
      dialect: pgDialect(),
      plugins: [new QueryLimitPlugin({ maxRows: 100 })],
      schema: defineSchema({
        tables: {
          users: { id: serial().primaryKey(), name: text().notNull() },
        },
      }),
    })
    const q = db.selectFrom("users").select("id").toSQL()
    expect(q.sql).toContain("LIMIT $1")
    expect(q.params).toEqual([100])
  })

  it("does NOT override existing LIMIT", () => {
    const db = sumak({
      dialect: pgDialect(),
      plugins: [new QueryLimitPlugin({ maxRows: 1000 })],
      schema: defineSchema({
        tables: {
          users: { id: serial().primaryKey(), name: text().notNull() },
        },
      }),
    })
    const q = db.selectFrom("users").select("id").limit(5).toSQL()
    expect(q.sql).toContain("LIMIT $1")
    expect(q.params).toEqual([5])
  })

  it("does not affect INSERT", () => {
    const db = sumak({
      dialect: pgDialect(),
      plugins: [new QueryLimitPlugin()],
      schema: defineSchema({
        tables: {
          users: { id: serial().primaryKey(), name: text().notNull() },
        },
      }),
    })
    const q = db.insertInto("users").values({ name: "Alice" }).toSQL()
    expect(q.sql).not.toContain("LIMIT")
  })

  it("does not affect UPDATE", () => {
    const db = sumak({
      dialect: pgDialect(),
      plugins: [new QueryLimitPlugin()],
      schema: defineSchema({
        tables: {
          users: { id: serial().primaryKey(), name: text().notNull() },
        },
      }),
    })
    const q = db
      .update("users")
      .set({ name: "Bob" })
      .where(({ users }) => users.id.eq(1))
      .toSQL()
    expect(q.sql).not.toContain("LIMIT 1000")
  })
})

describe("queryLimit limits only the statement itself", () => {
  const schema = defineSchema({
    tables: {
      users: { id: serial().primaryKey(), name: text().notNull() },
      posts: { id: serial().primaryKey(), userId: integer().notNull() },
    },
  })
  const plugins = [queryLimit({ maxRows: 2 })]
  const db = sumak({ dialect: pgDialect(), plugins, schema })
  const postIds = () => db.selectFrom("posts").select("userId")

  it("leaves IN, EXISTS and scalar subqueries whole", () => {
    expect(
      db
        .selectFrom("users")
        .select(({ users }) => ({
          id: users.id,
          posts: scalar(db.selectFrom("posts").select({ n: count() })),
        }))
        .where(({ users }) => users.id.in(postIds()))
        .where(({ users }) =>
          exists(
            db
              .selectFrom("posts")
              .select("id")
              .where(({ posts }) => posts.userId.eq(users.id)),
          ),
        )
        .toSQL().sql,
    ).toBe(
      'SELECT "id" AS "id", (SELECT COUNT(*) AS "n" FROM "posts") AS "posts" FROM "users" WHERE (("id" IN (SELECT "userId" FROM "posts")) AND (EXISTS (SELECT "id" FROM "posts" WHERE ("userId" = "users"."id")))) LIMIT $1',
    )
  })

  it("leaves a derived table, a CTE and the operands of a set operation whole", () => {
    const derived = db.selectFrom(postIds().as("t")).select("userId")
    expect(derived.toSQL().sql).toBe(
      'SELECT "userId" FROM (SELECT "userId" FROM "posts") AS "t" LIMIT $1',
    )
    expect(db.selectFrom("users").with("c", postIds()).select("id").toSQL().sql).toBe(
      'WITH "c" AS (SELECT "userId" FROM "posts") SELECT "id" FROM "users" LIMIT $1',
    )
    expect(
      db.selectFrom("users").select("id").union(db.selectFrom("posts").select("id")).toSQL().sql,
    ).toBe('SELECT "id" FROM "users" UNION SELECT "id" FROM "posts" LIMIT $1')
  })

  it("leaves the subqueries and the source of a write whole", () => {
    expect(
      db
        .deleteFrom("users")
        .where(({ users }) => users.id.in(postIds()))
        .toSQL().sql,
    ).toBe('DELETE FROM "users" WHERE ("id" IN (SELECT "userId" FROM "posts"))')
    expect(
      db
        .insertInto("posts")
        .fromSelect(
          ["userId"],
          db.selectFrom("users").select(({ users }) => ({ userId: users.id })),
        )
        .toSQL().sql,
    ).toBe('INSERT INTO "posts" ("userId") SELECT "id" AS "userId" FROM "users"')
  })

  it("leaves the query of a view whole and limits the statement EXPLAIN runs", () => {
    const select = db.selectFrom("users").select("id").build()
    expect(compileDDL(db, ddl(db).createView("v").asSelect(select).build()).sql).toBe(
      'CREATE VIEW "v" AS SELECT "id" FROM "users"',
    )
    expect(db.compile({ type: "explain", statement: select }).sql).toBe(
      'EXPLAIN SELECT "id" FROM "users" LIMIT $1',
    )
    expect(db.compile(select).sql).toBe('SELECT "id" FROM "users" LIMIT $1')
  })

  it("prints the limit once on every dialect", () => {
    const sqlOf = (dialect: Dialect) => {
      const other = sumak({ dialect, plugins, schema }) as unknown as typeof db
      return other
        .selectFrom("users")
        .select("id")
        .where(({ users }) => users.id.in(other.selectFrom("posts").select("userId")))
        .toSQL().sql
    }
    expect(sqlOf(mysqlDialect())).toBe(
      "SELECT `id` FROM `users` WHERE (`id` IN (SELECT `userId` FROM `posts`)) LIMIT ?",
    )
    expect(sqlOf(sqliteDialect())).toBe(
      'SELECT "id" FROM "users" WHERE ("id" IN (SELECT "userId" FROM "posts")) LIMIT ?',
    )
    expect(sqlOf(mssqlDialect())).toBe(
      "SELECT TOP (@p0) [id] FROM [users] WHERE ([id] IN (SELECT [userId] FROM [posts]))",
    )
  })

  it("does not lose rows a filter matches", async () => {
    const raw = new Database(":memory:")
    raw.exec("CREATE TABLE users (id integer primary key, name text)")
    raw.exec("CREATE TABLE posts (id integer primary key, userId integer)")
    raw.exec("INSERT INTO users VALUES (1, 'a'), (2, 'b')")
    raw.exec("INSERT INTO posts VALUES (1, 1), (2, 1), (3, 2)")
    const lite = sumak({
      dialect: sqliteDialect(),
      driver: betterSqlite3Driver(raw as unknown as BetterSqlite3Database),
      plugins,
      schema,
    })
    const rows = await lite
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.id.in(lite.selectFrom("posts").select("userId")))
      .orderBy("id")
      .many()
    expect(rows).toEqual([{ id: 1 }, { id: 2 }])
  })
})
