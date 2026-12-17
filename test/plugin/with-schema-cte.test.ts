import { describe, expect, it } from "vitest"

import type { ExpressionNode, SelectNode } from "../../src/ast/nodes.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    users: { id: serial().primaryKey(), name: text().notNull() },
    posts: { id: serial().primaryKey(), user_id: integer().notNull() },
  },
})

const db = sumak({ dialect: pgDialect(), schema }).withSchema("app")
const postUsers = db.selectFrom("posts").select("user_id")

const inSelect = (select: SelectNode): ExpressionNode => ({
  type: "in",
  expr: { type: "column_ref", column: "id" },
  values: select,
  negated: false,
})

describe("withSchema and CTE names", () => {
  it("leaves a name that WITH declares unprefixed, and prefixes the tables around it", () => {
    expect(db.with("x", postUsers).selectFrom("x").selectAll().toSQL().sql).toBe(
      'WITH "x" AS (SELECT "user_id" FROM "app"."posts") SELECT * FROM "x"',
    )
  })

  it("prefixes a real table that is not under any WITH of that name", () => {
    expect(db.with("x", postUsers).selectFrom("users").selectAll().toSQL().sql).toBe(
      'WITH "x" AS (SELECT "user_id" FROM "app"."posts") SELECT * FROM "app"."users"',
    )
  })

  it("leaves the name alone at any nesting depth", () => {
    const reader = db.with("x", postUsers).selectFrom("x").select("user_id").build()
    const outer = db.with("x", postUsers).selectFrom("users").select("id").build()
    const inner = { ...reader, ctes: [] }
    const deep: SelectNode = {
      ...inner,
      where: { type: "exists", query: inner, negated: false },
    }
    const statement: SelectNode = { ...outer, where: inSelect(deep) }
    expect(db.compile(statement).sql).toBe(
      'WITH "x" AS (SELECT "user_id" FROM "app"."posts") SELECT "id" FROM "app"."users" WHERE ("id" IN (SELECT "user_id" FROM "x" WHERE (EXISTS (SELECT "user_id" FROM "x"))))',
    )
  })

  it("prefixes a table of the same name when it sits outside the WITH that declares it", () => {
    const withX = db.with("users", postUsers).selectFrom("users").select("user_id").build()
    const outside: SelectNode = {
      ...db.selectFrom("users").select("id").build(),
      where: inSelect(withX),
    }
    expect(db.compile(outside).sql).toBe(
      'SELECT "id" FROM "app"."users" WHERE ("id" IN (WITH "users" AS (SELECT "user_id" FROM "app"."posts") SELECT "user_id" FROM "users"))',
    )
  })

  it("a non-recursive CTE reads the real table of its own name inside its body", () => {
    expect(
      db.with("users", db.selectFrom("users").select("id")).selectFrom("users").select("id").toSQL()
        .sql,
    ).toBe('WITH "users" AS (SELECT "id" FROM "app"."users") SELECT "id" FROM "users"')
  })
})
