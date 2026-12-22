import { describe, expect, it } from "vitest"

import type { SelectNode } from "../../src/ast/nodes.ts"
import { createSelectNode, tableRef } from "../../src/ast/nodes.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { SqlitePrinter } from "../../src/printer/sqlite.ts"
import { val } from "../../src/query/expression.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    users: { id: serial().primaryKey(), name: text().notNull() },
    posts: { id: serial().primaryKey(), user_id: integer(), title: text().notNull() },
  },
})

describe("Lateral JOIN", () => {
  const db = sumak({ dialect: pgDialect(), schema })

  it("INNER JOIN LATERAL builds a lateral join node", () => {
    const sub = db.selectFrom("posts").select("id", "user_id")
    const q = db
      .selectFrom("users")
      .selectAll()
      .innerJoinLateral(
        () => sub.as("p"),
        ({ users, p }) => users.id.eq(p.user_id),
      )
      .build()
    expect(q.joins).toHaveLength(1)
    expect(q.joins[0]!.lateral).toBe(true)
    expect(q.joins[0]!.joinType).toBe("INNER")
  })

  it("LEFT JOIN LATERAL builds a lateral join node", () => {
    const sub = db.selectFrom("posts").select("id", "user_id")
    const q = db
      .selectFrom("users")
      .selectAll()
      .leftJoinLateral(
        () => sub.as("p"),
        ({ users, p }) => users.id.eq(p.user_id),
      )
      .build()
    expect(q.joins[0]!.lateral).toBe(true)
    expect(q.joins[0]!.joinType).toBe("LEFT")
  })

  it("PG prints INNER JOIN LATERAL", () => {
    const sub = db.selectFrom("posts").select("id", "title", "user_id")
    const q = db
      .selectFrom("users")
      .selectAll()
      .innerJoinLateral(
        () => sub.as("p"),
        ({ users, p }) => users.id.eq(p.user_id),
      )
      .toSQL()
    expect(q.sql).toContain("INNER JOIN LATERAL")
    expect(q.sql).toContain("AS")
    expect(q.sql).toContain("ON")
  })

  it("MySQL prints LEFT JOIN LATERAL", () => {
    const mydb = sumak({ dialect: mysqlDialect(), schema })
    const sub = mydb.selectFrom("posts").select("id")
    const q = mydb
      .selectFrom("users")
      .selectAll()
      .leftJoinLateral(
        () => sub.as("p"),
        () => val(true),
      )
      .toSQL()
    expect(q.sql).toContain("LEFT JOIN LATERAL")
  })

  it("regular JOIN does not have LATERAL", () => {
    const q = db
      .selectFrom("users")
      .selectAll()
      .innerJoin("posts", ({ users, posts }) => users.id.eq(posts.user_id))
      .toSQL()
    expect(q.sql).toContain("INNER JOIN")
    expect(q.sql).not.toContain("LATERAL")
  })
})

describe("LATERAL JOIN rejection on SQLite", () => {
  it("throws UnsupportedDialectFeatureError instead of emitting invalid SQL", () => {
    const printer = new SqlitePrinter()
    const sub: SelectNode = {
      ...createSelectNode(),
      from: tableRef("orders"),
      columns: [{ type: "star" }],
    }
    const node: SelectNode = {
      ...createSelectNode(),
      from: tableRef("users"),
      columns: [{ type: "star" }],
      joins: [
        {
          type: "join",
          joinType: "CROSS",
          table: { type: "subquery", query: sub, alias: "s" },
          lateral: true,
        },
      ],
    }
    expect(() => printer.print(node)).toThrow(UnsupportedDialectFeatureError)
  })

  it("non-lateral joins still work on SQLite", () => {
    const sqliteDb = sumak({
      dialect: sqliteDialect(),
      schema: defineSchema({
        tables: {
          users: { id: serial().primaryKey() },
          orders: { id: serial().primaryKey(), user_id: serial() },
        },
      }),
    })
    const r = sqliteDb
      .selectFrom("users")
      .innerJoin("orders", ({ users, orders }) => users.id.eq(orders.user_id))
      .select(({ users }) => ({ id: users.id }))
      .toSQL()
    expect(r.sql).toContain("INNER JOIN")
  })
})
