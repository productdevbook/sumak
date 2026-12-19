import { describe, expect, it } from "vitest"

import { mysqlDialect } from "../src/dialect/mysql.ts"
import { pgDialect } from "../src/dialect/pg.ts"
import { planMigration } from "../src/migrate/runner.ts"
import { MultiTenantPlugin } from "../src/plugin/multi-tenant.ts"
import { sql } from "../src/query/sql.ts"
import { enumType, integer, serial, text } from "../src/schema/column.ts"
import { defineSchema } from "../src/schema/define-schema.ts"
import { sumak } from "../src/sumak.ts"
import type { SQLDialect } from "../src/types.ts"

describe("Audit #13 regressions", () => {
  describe("nested sql`` template sentinel renumbering", () => {
    it("inner sentinels do not collide with outer", () => {
      const inner = sql`inner=${"INNER_VAL"}`
      const outer = sql`SELECT ${"OUTER_VAL"}, (${inner}) FROM t`
      const node = (outer as any).node as { sql: string; params: unknown[] }
      expect(node.params).toEqual(["OUTER_VAL", "INNER_VAL"])
      // Each sentinel index should appear exactly once.
      expect(node.sql).toContain("SUMAK_PARAM_0")
      expect(node.sql).toContain("SUMAK_PARAM_1")
      // sanity: two distinct sentinels, not two _0
      expect(node.sql.match(/SUMAK_PARAM_0/g)).toHaveLength(1)
      expect(node.sql.match(/SUMAK_PARAM_1/g)).toHaveLength(1)
    })

    it("doubly nested templates keep params in order", () => {
      const a = sql`a=${"A"}`
      const b = sql`b=${"B"},${a}`
      const c = sql`${"C"},${b}`
      const node = (c as any).node as { params: unknown[]; sql: string }
      expect(node.params).toEqual(["C", "B", "A"])
      expect(node.sql.match(/SUMAK_PARAM_0/g)).toHaveLength(1)
      expect(node.sql.match(/SUMAK_PARAM_1/g)).toHaveLength(1)
      expect(node.sql.match(/SUMAK_PARAM_2/g)).toHaveLength(1)
    })
  })

  describe("MultiTenantPlugin traverses CTEs and subqueries", () => {
    const plugin = new MultiTenantPlugin({ tables: ["users"], tenantId: 42 })
    const db = sumak({
      dialect: pgDialect(),
      plugins: [plugin],
      schema: defineSchema({
        tables: {
          users: { id: serial().primaryKey(), name: text(), tenant_id: integer() },
          posts: { id: serial().primaryKey(), user_id: integer(), tenant_id: integer() },
        },
      }),
    })

    it("filters tenant_id inside a CTE over a target table", () => {
      const cte = db.selectFrom("users").select("id", "name")
      const r = db.selectFrom("posts").with("active_users", cte).select("id").toSQL()
      // CTE body must filter tenant_id; without this the outer query
      // was shielded but the CTE leaked every tenant's rows.
      expect(r.sql).toMatch(
        /WITH "active_users" AS \(SELECT "id", "name" FROM "users" WHERE \("tenant_id" = \$1\)\)/,
      )
      expect(r.params).toContain(42)
    })

    it("filter is applied exactly once — not re-injected on re-walk", () => {
      const cte = db.selectFrom("users").select("id")
      const r = db.selectFrom("posts").with("u", cte).select("id").toSQL()
      // Exactly one `tenant_id = $N` predicate inside the CTE. Without
      // the MultiTenantApplied idempotency flag the walker re-applied
      // the plugin on recursion and emitted `tenant_id=$1 AND tenant_id=$2`.
      const matches = r.sql.match(/"tenant_id" = \$\d+/g) ?? []
      expect(matches).toHaveLength(1)
    })
  })

  describe("enumType escapes single quotes in values", () => {
    const ddl = (dialect: SQLDialect, ...values: [string, ...string[]]): string => {
      const schema = defineSchema({ tables: { t: { s: enumType(...values) } } })
      const db = sumak({
        dialect: { mysql: () => mysqlDialect(), pg: () => pgDialect() }[dialect as "pg"](),
        schema,
      })
      return planMigration(db, {}, schema).steps[0]!.sql
    }

    it("embedded single quote is doubled", () => {
      expect(ddl("mysql", "a", "b'c")).toBe("CREATE TABLE `t` (`s` enum('a','b''c'))")
      expect(ddl("pg", "a", "b'c")).toContain("IN ('a', 'b''c')")
    })

    it("quote-breakout payload stays inside the string literal", () => {
      const payload = "x'); DROP TABLE users; --"
      expect(ddl("mysql", "ok", payload)).toBe(
        "CREATE TABLE `t` (`s` enum('ok','x''); DROP TABLE users; --'))",
      )
      expect(ddl("pg", "ok", payload)).toContain("'x''); DROP TABLE users; --'")
    })
  })
})
