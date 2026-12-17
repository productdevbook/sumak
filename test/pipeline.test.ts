import { describe, expect, it } from "vitest"

import { typedAnd, typedCol, typedEq, typedLit } from "../src/ast/typed-expression.ts"
import { pgDialect } from "../src/dialect/pg.ts"
import { createRule, optimize } from "../src/optimize/optimizer.ts"
import { integer, serial, text } from "../src/schema/column.ts"
import { defineSchema } from "../src/schema/define-schema.ts"
import { sumak } from "../src/sumak.ts"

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

  it("optimization can be disabled", () => {
    const db2 = sumak({
      dialect: pgDialect(),
      optimizeQueries: false,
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

  it("custom rules via config", () => {
    const addCommentRule = createRule({
      name: "test-rule",
      match: (node) => node.type === "select",
      apply: (node) => node, // no-op for testing
    })

    const db2 = sumak({
      dialect: pgDialect(),
      rules: [addCommentRule],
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

    it("normalize: false still runs the rewrite rules", () => {
      const db2 = sumak({
        dialect: pgDialect(),
        schema: defineSchema({ tables }),
        normalize: false,
      })
      const sub = db2.selectFrom("users").selectAll()
      expect(db2.selectFrom(sub.as("u")).selectAll().toSQL().sql).toBe(
        'SELECT * FROM "users" AS "u"',
      )
    })

    it("optimize() with normalize: false does not normalize", () => {
      const db2 = sumak({
        dialect: pgDialect(),
        schema: defineSchema({ tables }),
        optimizeQueries: false,
        normalize: false,
      })
      const node = db2.selectFrom("users").select("id").where(filter).build()
      expect(optimize(node, { normalize: false })).toBe(node)
      expect(optimize(node)).not.toBe(node)
    })

    it("custom rules run in addition to the built-in rules", () => {
      const db2 = sumak({
        dialect: pgDialect(),
        schema: defineSchema({ tables }),
        rules: [limitFive],
      })
      const sub = db2.selectFrom("users").selectAll()
      expect(db2.selectFrom(sub.as("u")).selectAll().toSQL().sql).toBe(
        'SELECT * FROM "users" AS "u" LIMIT 5',
      )
    })

    it("disableRules still switches a built-in rule off next to custom rules", () => {
      const db2 = sumak({
        dialect: pgDialect(),
        schema: defineSchema({ tables }),
        rules: [limitFive],
        optimizeQueries: { disableRules: ["subquery-flattening"] },
      })
      const sub = db2.selectFrom("users").selectAll()
      expect(db2.selectFrom(sub.as("u")).selectAll().toSQL().sql).toBe(
        'SELECT * FROM (SELECT * FROM "users") AS "u" LIMIT 5',
      )
    })
  })
})
