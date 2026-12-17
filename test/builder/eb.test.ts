import { describe, expect, it } from "vitest"

import {
  and,
  avg,
  case_,
  cast,
  coalesce,
  Col,
  count,
  exists,
  jsonRef,
  max,
  min,
  not,
  notExists,
  or,
  sum,
  textSearch,
  val,
} from "../../src/builder/eb.ts"
import { select } from "../../src/builder/select.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { serial, text, integer, boolean, jsonb } from "../../src/schema/column.ts"
import { sumak } from "../../src/sumak.ts"

const db = sumak({
  dialect: pgDialect(),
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
})

const p = db.printer()

describe("Clean callback API", () => {
  describe("where callback", () => {
    it("simple eq", () => {
      const q = db.selectFrom("users").where(({ id }) => id.eq(42))
      const r = q.compile(p)
      expect(r.sql).toBe('SELECT * FROM "users" WHERE ("id" = $1)')
      expect(r.params).toEqual([42])
    })

    it("string like", () => {
      const q = db.selectFrom("users").where(({ name }) => name.like("%ali%"))
      expect(q.compile(p).sql).toContain("LIKE")
    })

    it("gt comparison", () => {
      const q = db.selectFrom("users").where(({ age }) => age.gt(18))
      const r = q.compile(p)
      expect(r.sql).toContain(">")
      expect(r.params).toEqual([18])
    })

    it("in list", () => {
      const q = db.selectFrom("users").where(({ id }) => id.in([1, 2, 3]))
      const r = q.compile(p)
      expect(r.sql).toContain("IN")
      expect(r.params).toEqual([1, 2, 3])
    })

    it("isNull", () => {
      const q = db.selectFrom("users").where(({ age }) => age.isNull())
      expect(q.compile(p).sql).toContain("IS NULL")
    })

    it("isNotNull", () => {
      const q = db.selectFrom("users").where(({ email }) => email.isNull({ negate: true }))
      expect(q.compile(p).sql).toContain("IS NOT NULL")
    })

    it("between", () => {
      const q = db.selectFrom("users").where(({ age }) => age.between(18, 65))
      const r = q.compile(p)
      expect(r.sql).toContain("BETWEEN")
      expect(r.params).toEqual([18, 65])
    })

    it("notIn", () => {
      const q = db.selectFrom("users").where(({ id }) => id.in([99, 100], { negate: true }))
      expect(q.compile(p).sql).toContain("NOT IN")
    })

    it("eq(null) auto-lowers to IS NULL (= NULL never matches)", () => {
      const q = db.selectFrom("users").where(({ age }) => age.eq(null as any))
      const r = q.compile(p)
      expect(r.sql).toContain("IS NULL")
      expect(r.sql).not.toContain("= $")
      expect(r.params).toEqual([])
    })

    it("neq(null) auto-lowers to IS NOT NULL", () => {
      const q = db.selectFrom("users").where(({ age }) => age.neq(null as any))
      const r = q.compile(p)
      expect(r.sql).toContain("IS NOT NULL")
      expect(r.sql).not.toContain("!= $")
      expect(r.params).toEqual([])
    })

    it("eq(val(null)) also auto-lowers to IS NULL", async () => {
      const { val } = await import("../../src/builder/eb.ts")
      const q = db.selectFrom("users").where(({ age }) => age.eq(val(null) as any))
      const r = q.compile(p)
      expect(r.sql).toContain("IS NULL")
      expect(r.sql).not.toContain("= NULL")
      expect(r.sql).not.toContain("= $")
    })

    it("neq(val(null)) also auto-lowers to IS NOT NULL", async () => {
      const { val } = await import("../../src/builder/eb.ts")
      const q = db.selectFrom("users").where(({ age }) => age.neq(val(null) as any))
      const r = q.compile(p)
      expect(r.sql).toContain("IS NOT NULL")
      expect(r.sql).not.toContain("!= NULL")
      expect(r.sql).not.toContain("!= $")
    })

    it("in with empty array → FALSE (never-matches), no invalid SQL", () => {
      const q = db.selectFrom("users").where(({ id }) => id.in([]))
      const r = q.compile(p)
      expect(r.sql).toContain("FALSE")
      expect(r.sql).not.toContain("IN ()")
      expect(r.params).toEqual([])
    })

    it("notIn with empty array → TRUE (always-matches)", () => {
      const q = db.selectFrom("users").where(({ id }) => id.in([], { negate: true }))
      const r = q.compile(p)
      expect(r.sql).toContain("TRUE")
      expect(r.sql).not.toContain("IN ()")
    })

    it("and combinator", () => {
      const q = db.selectFrom("users").where(({ age, active }) => and(age.gt(18), active.eq(true)))
      const r = q.compile(p)
      expect(r.sql).toContain("AND")
      expect(r.params).toEqual([18, true])
    })

    it("or combinator", () => {
      const q = db
        .selectFrom("users")
        .where(({ name, email }) => or(name.like("%alice%"), email.like("%alice%")))
      expect(q.compile(p).sql).toContain("OR")
    })

    it("neq", () => {
      const q = db.selectFrom("users").where(({ active }) => active.neq(false))
      expect(q.compile(p).sql).toContain("!=")
    })

    it("gte / lte", () => {
      const q1 = db.selectFrom("users").where(({ age }) => age.gte(18))
      expect(q1.compile(p).sql).toContain(">=")

      const q2 = db.selectFrom("users").where(({ age }) => age.lte(65))
      expect(q2.compile(p).sql).toContain("<=")
    })
  })

  describe("join callback", () => {
    it("innerJoin with table-qualified columns", () => {
      const q = db
        .selectFrom("users")
        .innerJoin("posts", ({ users, posts }) => users.id.eq(posts.userId))
      const r = q.compile(p)
      expect(r.sql).toContain("INNER JOIN")
      expect(r.sql).toContain('"users"."id"')
      expect(r.sql).toContain('"posts"."userId"')
    })

    it("leftJoin with callback", () => {
      const q = db
        .selectFrom("users")
        .leftJoin("posts", ({ users, posts }) => users.id.eq(posts.userId))
      expect(q.compile(p).sql).toContain("LEFT JOIN")
    })
  })

  describe("update where callback", () => {
    it("update with callback where", () => {
      const q = db
        .update("users")
        .set({ name: "Bob" })
        .where(({ id }) => id.eq(1))
      const r = q.compile(p)
      expect(r.sql).toContain("UPDATE")
      expect(r.sql).toContain("WHERE")
    })
  })

  describe("delete where callback", () => {
    it("delete with callback where", () => {
      const q = db.deleteFrom("users").where(({ id }) => id.eq(1))
      const r = q.compile(p)
      expect(r.sql).toContain("DELETE FROM")
      expect(r.sql).toContain("WHERE")
    })
  })

  describe("select + where chain", () => {
    it("full query with callback API", () => {
      const q = db
        .selectFrom("users")
        .select("id", "name", "email")
        .where(({ age, active }) => and(age.gte(18), active.eq(true)))
        .orderBy("name")
        .limit(10)
      const r = q.compile(p)
      expect(r.sql).toContain("SELECT")
      expect(r.sql).toContain("WHERE")
      expect(r.sql).toContain("ORDER BY")
      expect(r.sql).toContain("LIMIT")
      expect(r.params).toEqual([18, true])
    })
  })

  describe("aggregate functions", () => {
    it("count() — no argument emits COUNT(*)", () => {
      const q = db.selectFrom("users").select({ total: count() })
      const r = q.compile(p)
      expect(r.sql).toContain("COUNT(*)")
    })

    it("count(col) — argument emits COUNT(<col>), not COUNT(*)", () => {
      // Semantically distinct from COUNT(*) — COUNT(col) skips nulls.
      // Previously the overload was missing and any extra argument was
      // silently dropped, always yielding COUNT(*).
      const q = db.selectFrom("users").select({ total: count(new Col("name")) })
      const r = q.compile(p)
      expect(r.sql).toContain('COUNT("name")')
      expect(r.sql).not.toContain("COUNT(*)")
    })

    it("sum()", () => {
      const q = db.selectFrom("users").select({ s: sum(val(1) as any) })
      const r = q.compile(p)
      expect(r.sql).toContain("SUM(")
    })

    it("avg()", () => {
      const q = db.selectFrom("users").select({ a: avg(val(1) as any) })
      const r = q.compile(p)
      expect(r.sql).toContain("AVG(")
    })

    it("min()", () => {
      const q = db.selectFrom("users").select({ m: min(val(1) as any) })
      const r = q.compile(p)
      expect(r.sql).toContain("MIN(")
    })

    it("max()", () => {
      const q = db.selectFrom("users").select({ m: max(val(1) as any) })
      const r = q.compile(p)
      expect(r.sql).toContain("MAX(")
    })

    it("coalesce()", () => {
      const q = db.selectFrom("users").select({ c: coalesce(val(null) as any, val(0) as any) })
      const r = q.compile(p)
      expect(r.sql).toContain("COALESCE(")
    })
  })

  describe("not()", () => {
    it("NOT expression", () => {
      const q = db.selectFrom("users").where(({ active }) => not(active.eq(true)))
      const r = q.compile(p)
      expect(r.sql).toContain("NOT")
    })
  })

  describe("exists / notExists", () => {
    it("EXISTS subquery", () => {
      const sub = select("id").from("posts").where({ type: "literal", value: true }).build()
      const q = db.selectFrom("users").where(() => exists(sub))
      const r = q.compile(p)
      expect(r.sql).toContain("EXISTS")
      expect(r.sql).toContain("SELECT")
    })

    it("NOT EXISTS subquery", () => {
      const sub = select("id").from("posts").where({ type: "literal", value: true }).build()
      const q = db.selectFrom("users").where(() => notExists(sub))
      const r = q.compile(p)
      expect(r.sql).toContain("NOT EXISTS")
    })
  })

  describe("cast()", () => {
    it("CAST expression", () => {
      const q = db.selectFrom("users").select({ t: cast(val(42), "text") })
      const r = q.compile(p)
      expect(r.sql).toContain("CAST(")
      expect(r.sql).toContain("AS text")
    })
  })

  describe("jsonRef()", () => {
    it("-> operator", () => {
      const q = db.selectFrom("users").select({ j: jsonRef(val(null) as any, "name", "->") })
      const r = q.compile(p)
      expect(r.sql).toContain("->")
    })

    it("->> operator", () => {
      const q = db.selectFrom("users").select({ j: jsonRef(val(null) as any, "name", "->>") })
      const r = q.compile(p)
      expect(r.sql).toContain("->>")
    })
  })

  describe("case_()", () => {
    it("simple CASE WHEN THEN ELSE END", () => {
      const q = db.selectFrom("users").select({
        result: case_()
          .when(val(true) as any, val(1))
          .else_(val(0))
          .end(),
      })
      const r = q.compile(p)
      expect(r.sql).toContain("CASE")
      expect(r.sql).toContain("WHEN")
      expect(r.sql).toContain("THEN")
      expect(r.sql).toContain("ELSE")
      expect(r.sql).toContain("END")
    })

    it("CASE with multiple WHEN clauses", () => {
      const q = db.selectFrom("users").select({
        result: case_()
          .when(val(true) as any, val("a"))
          .when(val(false) as any, val("b"))
          .end(),
      })
      const r = q.compile(p)
      const whenCount = (r.sql.match(/WHEN/g) || []).length
      expect(whenCount).toBe(2)
    })
  })

  describe("textSearch()", () => {
    it("PostgreSQL full-text search", () => {
      const q = db
        .selectFrom("users")
        .where(({ name }) => textSearch([name.toExpr()], val("alice")))
      const r = q.compile(p)
      expect(r.sql).toContain("to_tsvector")
      expect(r.sql).toContain("@@")
      expect(r.sql).toContain("to_tsquery")
    })

    it("with language option", () => {
      const q = db
        .selectFrom("users")
        .where(({ name }) => textSearch([name.toExpr()], val("alice"), { language: "english" }))
      const r = q.compile(p)
      expect(r.sql).toContain("'english'")
    })

    it("with mode option", () => {
      const q = db
        .selectFrom("users")
        .where(({ name }) => textSearch([name.toExpr()], val("alice"), { mode: "boolean" }))
      const r = q.compile(p)
      // Mode is dialect-specific; PG ignores it (tsvector/tsquery always)
      expect(r.sql).toContain("to_tsvector")
    })
  })
})
