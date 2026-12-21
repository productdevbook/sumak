import { describe, expect, it } from "vitest"

import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { and } from "../../src/query/expression.ts"
import { boolean, integer, serial, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const db = sumak({
  dialect: pgDialect(),
  schema: defineSchema({
    tables: {
      users: {
        id: serial().primaryKey(),
        name: text().notNull(),
        email: text().notNull(),
        active: boolean().defaultTo(true),
        createdAt: timestamp().defaultTo("now()"),
      },
      posts: {
        id: serial().primaryKey(),
        title: text().notNull(),
        userId: integer().notNull(),
      },
    },
  }),
})

describe("SelectBuilder", () => {
  it("builds SELECT * FROM table", () => {
    const q = db.selectFrom("users")
    expect(q.toSQL().sql).toBe('SELECT * FROM "users"')
  })

  it("builds SELECT with specific columns", () => {
    const q = db.selectFrom("users").select("id", "name")
    expect(q.toSQL().sql).toBe('SELECT "id", "name" FROM "users"')
  })

  it("builds SELECT DISTINCT", () => {
    const q = db.selectFrom("users").select("name").distinct()
    expect(q.toSQL().sql).toContain("DISTINCT")
  })

  it("builds SELECT with WHERE callback", () => {
    const q = db
      .selectFrom("users")
      .select("id", "name")
      .where(({ users }) => users.id.eq(42))
    const result = q.toSQL()
    expect(result.sql).toContain("WHERE")
    expect(result.sql).toContain("$1")
    expect(result.params).toEqual([42])
  })

  it("builds SELECT with INNER JOIN callback", () => {
    const q = db
      .selectFrom("users")
      .innerJoin("posts", ({ users, posts }) => users.id.eq(posts.userId))
    expect(q.toSQL().sql).toContain("INNER JOIN")
  })

  it("builds SELECT with LEFT JOIN callback", () => {
    const q = db
      .selectFrom("users")
      .leftJoin("posts", ({ users, posts }) => users.id.eq(posts.userId))
    expect(q.toSQL().sql).toContain("LEFT JOIN")
  })

  it("builds SELECT with ORDER BY", () => {
    const q = db.selectFrom("users").orderBy("name", "ASC")
    expect(q.toSQL().sql).toContain("ORDER BY")
  })

  it("builds SELECT with LIMIT and OFFSET", () => {
    const q = db.selectFrom("users").limit(10).offset(20)
    const result = q.toSQL()
    expect(result.sql).toContain("LIMIT $1 OFFSET $2")
    expect(result.params).toEqual([10, 20])
  })

  it("builds SELECT with GROUP BY and HAVING", () => {
    const q = db
      .selectFrom("users")
      .groupBy("active")
      .having(({ users }) => users.id.gt(5))
    const result = q.toSQL()
    expect(result.sql).toContain("GROUP BY")
    expect(result.sql).toContain("HAVING")
  })

  it("builds SELECT FOR UPDATE", () => {
    const q = db.selectFrom("users").lock({ mode: "update" })
    expect(q.toSQL().sql).toContain("FOR UPDATE")
  })

  it("works with MySQL dialect", () => {
    const mysqlDb = sumak({
      dialect: mysqlDialect(),
      schema: defineSchema({ tables: { users: { id: serial(), name: text().notNull() } } }),
    })
    const q = mysqlDb.selectFrom("users").select("id")
    const result = q.toSQL()
    expect(result.sql).toContain("`id`")
    expect(result.sql).toContain("`users`")
  })

  it("builds UNION query", () => {
    const q1 = db.selectFrom("users").select("id")
    const q2 = db.selectFrom("users").select("id")
    expect(q1.union(q2).toSQL().sql).toContain("UNION")
  })

  it("composes and/or in where", () => {
    const q = db
      .selectFrom("users")
      .where(({ users }) => and(users.active.eq(true), users.name.like("%ali%")))
    const result = q.toSQL()
    expect(result.sql).toContain("AND")
    expect(result.sql).toContain("LIKE")
  })

  it("builds INTERSECT query", () => {
    const q1 = db.selectFrom("users").select("id")
    const q2 = db.selectFrom("users").select("id")
    expect(q1.intersect(q2).toSQL().sql).toContain("INTERSECT")
  })

  it("builds EXCEPT query", () => {
    const q1 = db.selectFrom("users").select("id")
    const q2 = db.selectFrom("users").select("id")
    expect(q1.except(q2).toSQL().sql).toContain("EXCEPT")
  })

  it("builds INTERSECT ALL query", () => {
    const q1 = db.selectFrom("users").select("id")
    const q2 = db.selectFrom("users").select("id")
    expect(q1.intersectAll(q2).toSQL().sql).toContain("INTERSECT ALL")
  })

  it("builds EXCEPT ALL query", () => {
    const q1 = db.selectFrom("users").select("id")
    const q2 = db.selectFrom("users").select("id")
    expect(q1.exceptAll(q2).toSQL().sql).toContain("EXCEPT ALL")
  })

  it("builds FULL JOIN", () => {
    const q = db
      .selectFrom("users")
      .fullJoin("posts", ({ users, posts }) => users.id.eq(posts.userId))
    expect(q.toSQL().sql).toContain("FULL JOIN")
  })

  it("builds CROSS JOIN", () => {
    const q = db.selectFrom("users").crossJoin("posts")
    expect(q.toSQL().sql).toContain("CROSS JOIN")
  })
})
