import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { avg, case_, coalesce, count, max, min, sum, textSearch } from "../../src/pg.ts"
import { and, exists, not, notExists, or, val } from "../../src/query/expression.ts"
import { boolean, integer, jsonb, serial, text } from "../../src/schema/column.ts"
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
        age: integer(),
        active: boolean().defaultTo(true),
        meta: jsonb(),
      },
      posts: {
        id: serial().primaryKey(),
        title: text().notNull(),
        userId: integer().notNull(),
      },
    },
  }),
})

describe("Clean callback API", () => {
  describe("where callback", () => {
    it("simple eq", () => {
      const q = db.selectFrom("users").where(({ users }) => users.id.eq(42))
      const r = q.toSQL()
      expect(r.sql).toBe('SELECT * FROM "users" WHERE ("id" = $1)')
      expect(r.params).toEqual([42])
    })

    it("string like", () => {
      const q = db.selectFrom("users").where(({ users }) => users.name.like("%ali%"))
      expect(q.toSQL().sql).toContain("LIKE")
    })

    it("gt comparison", () => {
      const q = db.selectFrom("users").where(({ users }) => users.age.gt(18))
      const r = q.toSQL()
      expect(r.sql).toContain(">")
      expect(r.params).toEqual([18])
    })

    it("in list", () => {
      const q = db.selectFrom("users").where(({ users }) => users.id.in([1, 2, 3]))
      const r = q.toSQL()
      expect(r.sql).toContain("IN")
      expect(r.params).toEqual([1, 2, 3])
    })

    it("isNull", () => {
      const q = db.selectFrom("users").where(({ users }) => users.age.isNull())
      expect(q.toSQL().sql).toContain("IS NULL")
    })

    it("isNotNull", () => {
      const q = db.selectFrom("users").where(({ users }) => users.email.isNull({ negate: true }))
      expect(q.toSQL().sql).toContain("IS NOT NULL")
    })

    it("between", () => {
      const q = db.selectFrom("users").where(({ users }) => users.age.between(18, 65))
      const r = q.toSQL()
      expect(r.sql).toContain("BETWEEN")
      expect(r.params).toEqual([18, 65])
    })

    it("notIn", () => {
      const q = db
        .selectFrom("users")
        .where(({ users }) => users.id.in([99, 100], { negate: true }))
      expect(q.toSQL().sql).toContain("NOT IN")
    })

    it("eq(null) throws: = NULL never matches, isNull() does", () => {
      expect(() =>
        db.selectFrom("users").where(({ users }) => users.age.eq(null as never)),
      ).toThrow(/compares with NULL/)
    })

    it("neq(null) throws: use isNull({ negate: true })", () => {
      expect(() =>
        db.selectFrom("users").where(({ users }) => users.age.neq(null as never)),
      ).toThrow(/compares with NULL/)
    })

    it("eq(val(null)) throws like eq(null)", () => {
      expect(() =>
        db.selectFrom("users").where(({ users }) => users.age.eq(val(null) as never)),
      ).toThrow(/compares with NULL/)
    })

    it("neq(val(null)) throws like neq(null)", () => {
      expect(() =>
        db.selectFrom("users").where(({ users }) => users.age.neq(val(null) as never)),
      ).toThrow(/compares with NULL/)
    })

    it("in with empty array → FALSE (never-matches), no invalid SQL", () => {
      const q = db.selectFrom("users").where(({ users }) => users.id.in([]))
      const r = q.toSQL()
      expect(r.sql).toContain("FALSE")
      expect(r.sql).not.toContain("IN ()")
      expect(r.params).toEqual([])
    })

    it("notIn with empty array → TRUE (always-matches)", () => {
      const q = db.selectFrom("users").where(({ users }) => users.id.in([], { negate: true }))
      const r = q.toSQL()
      expect(r.sql).toContain("TRUE")
      expect(r.sql).not.toContain("IN ()")
    })

    it("and combinator", () => {
      const q = db
        .selectFrom("users")
        .where(({ users }) => and(users.age.gt(18), users.active.eq(true)))
      const r = q.toSQL()
      expect(r.sql).toContain("AND")
      expect(r.params).toEqual([18, true])
    })

    it("or combinator", () => {
      const q = db
        .selectFrom("users")
        .where(({ users }) => or(users.name.like("%alice%"), users.email.like("%alice%")))
      expect(q.toSQL().sql).toContain("OR")
    })

    it("neq", () => {
      const q = db.selectFrom("users").where(({ users }) => users.active.neq(false))
      expect(q.toSQL().sql).toContain("!=")
    })

    it("gte / lte", () => {
      const q1 = db.selectFrom("users").where(({ users }) => users.age.gte(18))
      expect(q1.toSQL().sql).toContain(">=")

      const q2 = db.selectFrom("users").where(({ users }) => users.age.lte(65))
      expect(q2.toSQL().sql).toContain("<=")
    })
  })

  describe("join callback", () => {
    it("innerJoin with table-qualified columns", () => {
      const q = db
        .selectFrom("users")
        .innerJoin("posts", ({ users, posts }) => users.id.eq(posts.userId))
      const r = q.toSQL()
      expect(r.sql).toContain("INNER JOIN")
      expect(r.sql).toContain('"users"."id"')
      expect(r.sql).toContain('"posts"."userId"')
    })

    it("leftJoin with callback", () => {
      const q = db
        .selectFrom("users")
        .leftJoin("posts", ({ users, posts }) => users.id.eq(posts.userId))
      expect(q.toSQL().sql).toContain("LEFT JOIN")
    })
  })

  describe("update where callback", () => {
    it("update with callback where", () => {
      const q = db
        .update("users")
        .set({ name: "Bob" })
        .where(({ users }) => users.id.eq(1))
      const r = q.toSQL()
      expect(r.sql).toContain("UPDATE")
      expect(r.sql).toContain("WHERE")
    })
  })

  describe("delete where callback", () => {
    it("delete with callback where", () => {
      const q = db.deleteFrom("users").where(({ users }) => users.id.eq(1))
      const r = q.toSQL()
      expect(r.sql).toContain("DELETE FROM")
      expect(r.sql).toContain("WHERE")
    })
  })

  describe("select + where chain", () => {
    it("full query with callback API", () => {
      const q = db
        .selectFrom("users")
        .select("id", "name", "email")
        .where(({ users }) => and(users.age.gte(18), users.active.eq(true)))
        .orderBy("name")
        .limit(10)
      const r = q.toSQL()
      expect(r.sql).toContain("SELECT")
      expect(r.sql).toContain("WHERE")
      expect(r.sql).toContain("ORDER BY")
      expect(r.sql).toContain("LIMIT")
      expect(r.params).toEqual([18, true, 10])
    })
  })

  describe("aggregate functions", () => {
    it("count() — no argument emits COUNT(*)", () => {
      const q = db.selectFrom("users").select({ total: count() })
      const r = q.toSQL()
      expect(r.sql).toContain("COUNT(*)")
    })

    it("count(col) — argument emits COUNT(<col>), not COUNT(*)", () => {
      // Semantically distinct from COUNT(*) — COUNT(col) skips nulls.
      // Previously the overload was missing and any extra argument was
      // silently dropped, always yielding COUNT(*).
      const q = db.selectFrom("users").select(({ users }) => ({ total: count(users.name) }))
      const r = q.toSQL()
      expect(r.sql).toContain('COUNT("name")')
      expect(r.sql).not.toContain("COUNT(*)")
    })

    it("sum()", () => {
      const q = db.selectFrom("users").select({ s: sum(val(1)) })
      const r = q.toSQL()
      expect(r.sql).toContain("SUM(")
    })

    it("avg()", () => {
      const q = db.selectFrom("users").select({ a: avg(val(1)) })
      const r = q.toSQL()
      expect(r.sql).toContain("AVG(")
    })

    it("min()", () => {
      const q = db.selectFrom("users").select({ m: min(val(1)) })
      const r = q.toSQL()
      expect(r.sql).toContain("MIN(")
    })

    it("max()", () => {
      const q = db.selectFrom("users").select({ m: max(val(1)) })
      const r = q.toSQL()
      expect(r.sql).toContain("MAX(")
    })

    it("coalesce()", () => {
      const q = db.selectFrom("users").select({ c: coalesce(val(null), val(0)) })
      const r = q.toSQL()
      expect(r.sql).toContain("COALESCE(")
    })
  })

  describe("not()", () => {
    it("NOT expression", () => {
      const q = db.selectFrom("users").where(({ users }) => not(users.active.eq(true)))
      const r = q.toSQL()
      expect(r.sql).toContain("NOT")
    })
  })

  describe("exists / notExists", () => {
    it("EXISTS subquery", () => {
      const sub = db.selectFrom("posts").select("id").where(val(true))
      const q = db.selectFrom("users").where(() => exists(sub))
      const r = q.toSQL()
      expect(r.sql).toContain("EXISTS")
      expect(r.sql).toContain("SELECT")
    })

    it("NOT EXISTS subquery", () => {
      const sub = db.selectFrom("posts").select("id").where(val(true))
      const q = db.selectFrom("users").where(() => notExists(sub))
      const r = q.toSQL()
      expect(r.sql).toContain("NOT EXISTS")
    })
  })

  describe("cast()", () => {
    it("CAST expression", () => {
      const q = db.selectFrom("users").select({ t: val(42).cast("text") })
      const r = q.toSQL()
      expect(r.sql).toContain("CAST(")
      expect(r.sql).toContain("AS text")
    })
  })

  describe("json access", () => {
    it("-> operator", () => {
      const q = db.selectFrom("users").select({ j: val(null as never).at("name") })
      const r = q.toSQL()
      expect(r.sql).toContain("->")
    })

    it("->> operator", () => {
      const q = db.selectFrom("users").select({ j: val(null as never).text("name") })
      const r = q.toSQL()
      expect(r.sql).toContain("->>")
    })
  })

  describe("case_()", () => {
    it("simple CASE WHEN THEN ELSE END", () => {
      const q = db.selectFrom("users").select({
        result: case_().when(val(true), val(1)).else_(val(0)).end(),
      })
      const r = q.toSQL()
      expect(r.sql).toContain("CASE")
      expect(r.sql).toContain("WHEN")
      expect(r.sql).toContain("THEN")
      expect(r.sql).toContain("ELSE")
      expect(r.sql).toContain("END")
    })

    it("CASE with multiple WHEN clauses", () => {
      const q = db.selectFrom("users").select({
        result: case_().when(val(true), val("a")).when(val(false), val("b")).end(),
      })
      const r = q.toSQL()
      const whenCount = (r.sql.match(/WHEN/g) || []).length
      expect(whenCount).toBe(2)
    })
  })

  describe("textSearch()", () => {
    it("PostgreSQL full-text search", () => {
      const q = db.selectFrom("users").where(({ users }) => textSearch([users.name], val("alice")))
      const r = q.toSQL()
      expect(r.sql).toContain("to_tsvector")
      expect(r.sql).toContain("@@")
      expect(r.sql).toContain("to_tsquery")
    })

    it("with language option", () => {
      const q = db
        .selectFrom("users")
        .where(({ users }) => textSearch([users.name], val("alice"), { language: "english" }))
      const r = q.toSQL()
      expect(r.sql).toContain("'english'")
    })

    it("with mode option", () => {
      const q = db
        .selectFrom("users")
        .where(({ users }) => textSearch([users.name], val("alice"), { mode: "boolean" }))
      const r = q.toSQL()
      // Mode is dialect-specific; PG ignores it (tsvector/tsquery always)
      expect(r.sql).toContain("to_tsvector")
    })
  })
})

describe("CASE with no WHEN is rejected at builder time", () => {
  it("case_().end() throws with a helpful message", () => {
    expect(() => case_().end()).toThrow(/requires at least one \.when/)
  })

  it("case_().else_(x).end() also throws (ELSE alone is still invalid)", () => {
    expect(() => case_().else_(val(1)).end()).toThrow(/requires at least one \.when/)
  })
})
