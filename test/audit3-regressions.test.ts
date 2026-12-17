import { describe, expect, it } from "vitest"

import { col } from "../src/ast/expression.ts"
import { compileDDL, ddl } from "../src/ddl.ts"
import { pgDialect } from "../src/dialect/pg.ts"
import { MultiTenantPlugin } from "../src/plugin/multi-tenant.ts"
import { Expression } from "../src/query/expression.ts"
import { integer, jsonb, serial, text } from "../src/schema/column.ts"
import { defineSchema } from "../src/schema/define-schema.ts"
import { sumak } from "../src/sumak.ts"

describe("Audit #3 regressions", () => {
  describe("valuesMany empty input", () => {
    it("throws with a helpful message on empty rows array", () => {
      const db = sumak({
        dialect: pgDialect(),
        schema: defineSchema({
          tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
        }),
      })
      expect(() => db.insertInto("users").values([])).toThrow(/at least one row/)
    })

    it("throws on .values({}) with an empty object", () => {
      const db = sumak({
        dialect: pgDialect(),
        schema: defineSchema({
          tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
        }),
      })
      expect(() =>
        db
          .insertInto("users")
          .values({} as any)
          .build(),
      ).toThrow(/at least one column/)
    })
  })

  describe("MERGE WHEN MATCHED UPDATE with empty set", () => {
    it("throws instead of emitting `UPDATE SET ` with no columns", () => {
      const db = sumak({
        dialect: pgDialect(),
        schema: defineSchema({
          tables: {
            users: { id: serial().primaryKey(), name: text().notNull() },
            staging: { id: serial().primaryKey(), name: text().notNull() },
          },
        }),
      })
      const m = db
        .mergeInto("users")
        .using("staging", "s", ({ users, s }) => users.id.eq(s.id))
        .whenMatched()
      expect(() => m.update({})).toThrow(/at least one column/)
    })
  })

  describe("InsertBuilder.defaultValues() refuses conflicting state", () => {
    const db = sumak({
      dialect: pgDialect(),
      schema: defineSchema({ tables: { users: { id: serial().primaryKey(), name: text() } } }),
    })

    it("defaultValues() emits DEFAULT VALUES with no columns and no rows", () => {
      const node = db.insertInto("users").defaultValues().build()
      expect(node.columns).toEqual([])
      expect(node.values).toEqual([])
      expect(node.defaultValues).toBe(true)
      const r = db.compile(node)
      expect(r.sql).toContain("DEFAULT VALUES")
      expect(r.sql).not.toContain('"name"')
    })

    it(".values(...).defaultValues() throws instead of mixing the two sources", () => {
      expect(() => db.insertInto("users").values({ name: "a" }).defaultValues()).toThrow(
        /cannot be combined with \.values\(\)/,
      )
    })

    it(".fromSelect(q).defaultValues() throws instead of mixing the two sources", () => {
      const source = db.selectFrom("users").select("id", "name")
      expect(() =>
        db.insertInto("users").fromSelect(["id", "name"], source).defaultValues(),
      ).toThrow(/cannot be combined with \.fromSelect\(\)/)
    })
  })

  describe("JSON atPath / textPath emits PG {a,b,c} array literal", () => {
    const jsonPath = (path: string, operator: "#>" | "#>>") =>
      new Expression<unknown>({ type: "json_access", expr: col("data"), path, operator })

    const db = sumak({
      dialect: pgDialect(),
      schema: defineSchema({ tables: { t: { id: serial().primaryKey(), data: jsonb() } } }),
    })

    it("#> path uses `'{a,b,c}'` form, not `'a.b.c'`", () => {
      const expr = jsonPath("address.city", "#>")
      const q = db.selectFrom("t").select({ v: expr }).toSQL()
      expect(q.sql).toContain("#>'{address,city}'")
      expect(q.sql).not.toContain("'address.city'")
    })

    it("#>> text-path uses `'{a,b,c}'` form", () => {
      const expr = jsonPath("a.b", "#>>")
      const q = db.selectFrom("t").select({ v: expr }).toSQL()
      expect(q.sql).toContain("#>>'{a,b}'")
    })

    it("rejects segments with injection-prone characters", () => {
      const expr = jsonPath("a,b", "#>")
      expect(() => db.selectFrom("t").select({ v: expr }).toSQL()).toThrow(
        /Invalid JSON path segment/,
      )
    })

    it("rejects empty segments (leading/trailing dot)", () => {
      const expr = jsonPath("a..b", "#>")
      expect(() => db.selectFrom("t").select({ v: expr }).toSQL()).toThrow(
        /Invalid JSON path segment/,
      )
    })

    it("rejects backslash and newline in path segments", () => {
      for (const bad of ["a\\b.c", "a.b\nc", "a.b\rc"]) {
        const expr = jsonPath(bad, "#>")
        expect(() => db.selectFrom("t").select({ v: expr }).toSQL()).toThrow(
          /Invalid JSON path segment/,
        )
      }
    })
  })

  describe("MultiTenant MERGE idempotency flag", () => {
    it("registering the plugin twice does not duplicate the tenant guard", () => {
      const plugin = new MultiTenantPlugin({ tables: ["users"], tenantId: 42 })
      const db = sumak({
        dialect: pgDialect(),
        plugins: [plugin, new MultiTenantPlugin({ tables: ["users"], tenantId: 42 })],
        schema: defineSchema({
          tables: {
            users: {
              id: serial().primaryKey(),
              name: text().notNull(),
              tenant_id: integer().defaultTo(0),
            },
            staging: { id: serial().primaryKey(), name: text().notNull() },
          },
        }),
      })
      const q = db
        .mergeInto("users")
        .using("staging", "s", ({ users, s }) => users.id.eq(s.id))
        .whenMatched()
        .update({ name: "x" })
        .toSQL()
      // tenant_id appears only in the ON target guard (one occurrence).
      const matches = q.sql.match(/"tenant_id"/g) ?? []
      expect(matches.length).toBe(1)
    })
  })

  describe("DDL CREATE TABLE AS SELECT merges SELECT params", () => {
    it("params from the inner SELECT survive into the compiled DDL", () => {
      const db = sumak({
        dialect: pgDialect(),
        schema: defineSchema({
          tables: {
            users: {
              id: serial().primaryKey(),
              age: integer(),
            },
          },
        }),
      })
      const asSelect = db
        .selectFrom("users")
        .where(({ users }) => users.age.gt(18))
        .select("id")
        .build()
      const base = ddl(db).createTable("adults").addColumn("id", "integer").build()
      const node = { ...base, asSelect }
      const r = compileDDL(db, node)
      expect(r.sql).toContain("CREATE TABLE")
      expect(r.params).toEqual([18])
    })
  })
})
