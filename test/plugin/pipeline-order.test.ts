import { describe, expect, it } from "vitest"

import { col, eq } from "../../src/ast/expression.ts"
import type { JoinNode } from "../../src/ast/nodes.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { createRule } from "../../src/optimize/optimizer.ts"
import { multiTenant } from "../../src/plugin/factories.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    users: { id: serial().primaryKey(), name: text(), tenant_id: integer() },
    posts: { id: serial().primaryKey(), user_id: integer(), tenant_id: integer() },
  },
})

const joinPosts: JoinNode = {
  type: "join",
  joinType: "INNER",
  table: { type: "table_ref", name: "posts" },
  on: eq(col("user_id", "posts"), col("id", "users")),
}

describe("compile order: before-hooks, rules, plugins, normalisation", () => {
  it.each([
    [
      "pg",
      () => pgDialect(),
      'SELECT "id" FROM "users" INNER JOIN "posts" ON (("posts"."user_id" = "users"."id") AND ("posts"."tenant_id" = $1)) WHERE ("users"."tenant_id" = $2)',
    ],
    [
      "mysql",
      () => mysqlDialect(),
      "SELECT `id` FROM `users` INNER JOIN `posts` ON ((`posts`.`user_id` = `users`.`id`) AND (`posts`.`tenant_id` = ?)) WHERE (`users`.`tenant_id` = ?)",
    ],
    [
      "sqlite",
      sqliteDialect,
      'SELECT "id" FROM "users" INNER JOIN "posts" ON (("posts"."user_id" = "users"."id") AND ("posts"."tenant_id" = ?)) WHERE ("users"."tenant_id" = ?)',
    ],
    [
      "mssql",
      mssqlDialect,
      "SELECT [id] FROM [users] INNER JOIN [posts] ON (([posts].[user_id] = [users].[id]) AND ([posts].[tenant_id] = @p0)) WHERE ([users].[tenant_id] = @p1)",
    ],
  ] as const)("a table a query:before hook joins is row-scoped on %s", (_, dialect, expected) => {
    const db = sumak({
      dialect: dialect(),
      schema,
      plugins: [multiTenant({ tables: ["users", "posts"], tenantId: () => 7 })],
    })
    db.hook("query:before", (ctx) =>
      ctx.node.type === "select"
        ? { ...ctx.node, joins: [...ctx.node.joins, joinPosts] }
        : undefined,
    )
    expect(db.selectFrom("users").select("id").toSQL()).toEqual({ sql: expected, params: [7, 7] })
  })

  it("a statement hook's added table is row-scoped too", () => {
    const db = sumak({
      dialect: pgDialect(),
      schema,
      plugins: [multiTenant({ tables: ["users", "posts"], tenantId: () => 7 })],
    })
    db.hook("select:before", (ctx) => ({ ...ctx.node, joins: [...ctx.node.joins, joinPosts] }))
    expect(db.selectFrom("users").select("id").toSQL().sql).toContain('("posts"."tenant_id" = $1)')
  })

  it("hooks run before rules, rules before plugins", () => {
    const seen: string[] = []
    const note = (step: string) => {
      if (seen[seen.length - 1] !== step) seen.push(step)
    }
    const db = sumak({
      dialect: pgDialect(),
      schema,
      optimize: {
        rules: [
          createRule({
            name: "record",
            match: () => {
              note("rule")
              return false
            },
            apply: (node) => node,
          }),
        ],
      },
      plugins: [
        {
          name: "record",
          transformNode: (node) => {
            note("plugin")
            return node
          },
        },
      ],
    })
    db.hook("select:before", () => {
      note("select:before")
    })
    db.hook("query:before", () => {
      note("query:before")
    })
    db.hook("query:after", () => {
      note("query:after")
    })
    db.selectFrom("users").select("id").toSQL()
    expect(seen).toEqual(["select:before", "query:before", "rule", "plugin", "query:after"])
  })
})
