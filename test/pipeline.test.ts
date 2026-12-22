import { describe, expect, it } from "vitest"

import { col, eq } from "../src/ast/expression.ts"
import { createSelectNode, tableRef } from "../src/ast/nodes.ts"
import type { SelectNode } from "../src/ast/nodes.ts"
import { typedCol } from "../src/ast/typed-expression.ts"
import { pgDialect } from "../src/dialect/pg.ts"
import { createRule } from "../src/optimize/optimizer.ts"
import { subqueryFlattening } from "../src/optimize/rules.ts"
import { sql } from "../src/query/sql.ts"
import { integer, serial, text } from "../src/schema/column.ts"
import { defineSchema } from "../src/schema/define-schema.ts"
import { sumak } from "../src/sumak.ts"
import { typedAnd, typedEq, typedLit } from "./helpers/typed-expression.ts"

describe("7-layer pipeline integration", () => {
  const db = sumak({
    dialect: pgDialect(),
    schema: defineSchema({
      tables: {
        users: {
          id: serial().primaryKey(),
          name: text().notNull(),
          age: integer().defaultTo(0),
        },
        posts: {
          id: serial().primaryKey(),
          title: text().notNull(),
          user_id: integer().notNull(),
        },
      },
    }),
  })

  it("keeps parameterized duplicate WHERE predicates", () => {
    const q = db
      .selectFrom("users")
      .select("id", "name")
      .where(({ users }) => users.name.eq("Alice"))
      .where(({ users }) => users.name.eq("Alice"))
      .toSQL()

    // Both survive on purpose. Collapsing them means reading the values, and
    // then the SQL text depends on them — see test/normalize/value-independence.
    // A redundant `name = $1 AND name = $2` costs one parameter, which the
    // planner discards; emitting several SQL texts from one call site costs
    // every plan cache, here and in the database.
    const aliceCount = q.params.filter((p) => p === "Alice").length
    expect(aliceCount).toBe(2)
    expect(q.sql).toContain("$1")
    expect(q.sql).toContain("$2")
  })

  it("works with plugins + normalization", () => {
    const db2 = sumak({
      dialect: pgDialect(),
      schema: defineSchema({
        tables: {
          users: {
            id: serial().primaryKey(),
            name: text().notNull(),
          },
        },
      }),
    })

    const q = db2.selectFrom("users").select("id", "name").toSQL()
    expect(q.sql).toContain("SELECT")
    expect(q.sql).toContain('"users"')
  })

  it("normalization is enabled by default", () => {
    // WHERE true should be eliminated
    const q = db.selectFrom("users").select("id").toSQL()

    expect(q.sql).not.toContain("WHERE")
  })

  it("normalization can be disabled", () => {
    const db2 = sumak({
      dialect: pgDialect(),
      normalize: false,
      schema: defineSchema({
        tables: {
          users: {
            id: serial().primaryKey(),
            name: text().notNull(),
          },
        },
      }),
    })

    const q = db2.selectFrom("users").select("id").toSQL()
    expect(q.sql).toContain("SELECT")
  })

  it("runs no rewrite rule by default", () => {
    const db2 = sumak({
      dialect: pgDialect(),
      schema: defineSchema({
        tables: {
          users: {
            id: serial().primaryKey(),
            name: text().notNull(),
          },
        },
      }),
    })

    const sub = db2.selectFrom("users").selectAll()
    expect(db2.selectFrom(sub.as("u")).selectAll().toSQL().sql).toBe(
      'SELECT * FROM (SELECT * FROM "users") AS "u"',
    )
  })

  it("custom rules via config", () => {
    const addCommentRule = createRule({
      name: "test-rule",
      match: (node) => node.type === "select",
      apply: (node) => node, // no-op for testing
    })

    const db2 = sumak({
      dialect: pgDialect(),
      optimize: { rules: [addCommentRule] },
      schema: defineSchema({
        tables: {
          users: {
            id: serial().primaryKey(),
            name: text().notNull(),
          },
        },
      }),
    })

    const q = db2.selectFrom("users").select("id").toSQL()
    expect(q.sql).toContain("SELECT")
  })

  it("constant folding in WHERE", () => {
    // Build a query that would have constant expressions
    const q = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.id.gt(0))
      .toSQL()

    expect(q.sql).toContain("WHERE")
    expect(q.params.length).toBeGreaterThan(0)
  })

  describe("normalize and optimize options", () => {
    const tables = { users: { id: serial().primaryKey(), name: text().notNull() } }
    const filter = typedAnd(typedEq(typedCol<number>("id"), typedLit(1)), typedLit(true))
    const limitFive = createRule({
      name: "limit-five",
      match: (node) => node.type === "select" && !node.limit,
      apply: (node) => ({ ...node, limit: { type: "literal", value: 5 } }) as typeof node,
    })

    it("normalizes by default", () => {
      const db2 = sumak({ dialect: pgDialect(), schema: defineSchema({ tables }) })
      expect(db2.selectFrom("users").select("id").where(filter).toSQL().sql).toBe(
        'SELECT "id" FROM "users" WHERE ("id" = 1)',
      )
    })

    it("normalize: false leaves the predicate as written", () => {
      const db2 = sumak({
        dialect: pgDialect(),
        schema: defineSchema({ tables }),
        normalize: false,
      })
      expect(db2.selectFrom("users").select("id").where(filter).toSQL().sql).toBe(
        'SELECT "id" FROM "users" WHERE (("id" = 1) AND TRUE)',
      )
    })

    it("opt-in rules run on the statement", () => {
      const db2 = sumak({
        dialect: pgDialect(),
        schema: defineSchema({ tables }),
        optimize: { rules: [subqueryFlattening, limitFive] },
      })
      const sub = db2.selectFrom("users").selectAll()
      expect(db2.selectFrom(sub.as("u")).selectAll().toSQL()).toEqual({
        sql: 'SELECT * FROM "users" AS "u" LIMIT $1',
        params: [5],
      })
    })
  })

  describe("default output has no rewrite that can change results", () => {
    it("a WHERE predicate on a joined table stays in WHERE", () => {
      expect(
        db
          .selectFrom("users")
          .innerJoin("posts", ({ users, posts }) => posts.user_id.eq(users.id))
          .select(({ users }) => ({ id: users.id }))
          .where(({ posts }) => posts.title.eq("a"))
          .toSQL(),
      ).toEqual({
        sql: 'SELECT "users"."id" AS "id" FROM "users" INNER JOIN "posts" ON ("posts"."user_id" = "users"."id") WHERE ("posts"."title" = $1)',
        params: ["a"],
      })
    })

    it("floating point is not folded", () => {
      expect(
        db
          .selectFrom("users")
          .select("id")
          .where(() => sql.lit(0.1).add(sql.lit(0.2)).eq(sql.lit(0.3)))
          .toSQL().sql,
      ).toBe('SELECT "id" FROM "users" WHERE ((0.1 + 0.2) = 0.3)')
    })

    it("integer arithmetic is folded only within int32", () => {
      expect(
        db
          .selectFrom("users")
          .select("id")
          .where(({ users }) => users.age.eq(sql.lit(1).add(sql.lit(2))))
          .toSQL().sql,
      ).toBe('SELECT "id" FROM "users" WHERE ("age" = 3)')
      expect(
        db
          .selectFrom("users")
          .select("id")
          .where(({ users }) => users.age.eq(sql.lit(2147483647).add(sql.lit(1))))
          .toSQL().sql,
      ).toBe('SELECT "id" FROM "users" WHERE ("age" = (2147483647 + 1))')
    })

    it("a CROSS JOIN with ON cannot be printed", () => {
      const node: SelectNode = {
        ...createSelectNode(),
        from: tableRef("users"),
        columns: [{ type: "star" }],
        joins: [
          {
            type: "join",
            joinType: "CROSS",
            table: tableRef("posts"),
            on: eq(col("user_id", "posts"), col("id", "users")),
          },
        ],
      }
      expect(() => db.compile(node)).toThrow("CROSS JOIN cannot have an ON condition")
    })
  })
})
