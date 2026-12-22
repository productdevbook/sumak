import { describe, expect, it } from "vitest"

import { col, eq, lit } from "../src/ast/expression.ts"
import type { DeleteNode, JoinNode } from "../src/ast/nodes.ts"
import { tableRef } from "../src/ast/nodes.ts"
import { pgDialect } from "../src/dialect/pg.ts"
import { OptimisticLockPlugin } from "../src/plugin/optimistic-lock.ts"
import { MysqlPrinter } from "../src/printer/mysql.ts"
import { PgPrinter } from "../src/printer/pg.ts"
import { SqlitePrinter } from "../src/printer/sqlite.ts"
import { integer, serial } from "../src/schema/column.ts"
import { defineSchema } from "../src/schema/define-schema.ts"
import { sumak } from "../src/sumak.ts"
import { createDeleteNode, createInsertNode } from "./helpers/nodes.ts"

describe("Audit #19 regressions", () => {
  describe("INSERT column / value dimension check", () => {
    it("throws when columns.length != values[i].length", () => {
      const node = {
        ...createInsertNode(tableRef("t")),
        columns: ["a", "b", "c"],
        values: [[lit(1), lit(2)]],
      }
      expect(() => new PgPrinter().print(node)).toThrow(/column \/ value count mismatch/)
    })

    it("accepts matching dimensions", () => {
      const node = {
        ...createInsertNode(tableRef("t")),
        columns: ["a", "b"],
        values: [[lit(1), lit(2)]],
      }
      const r = new PgPrinter().print(node)
      // Values may be parameterized or inlined depending on the
      // builder path — just assert it runs without throwing.
      expect(r.sql).toContain('INSERT INTO "t"')
    })
  })

  describe("OptimisticLockPlugin seeds version on INSERT", () => {
    it("appends version column with initial value", () => {
      const db = sumak({
        dialect: pgDialect(),
        plugins: [new OptimisticLockPlugin({ tables: ["orders"], column: "version" })],
        schema: defineSchema({
          tables: {
            orders: { id: serial().primaryKey(), total: integer(), version: integer() },
          },
        }),
      })
      const r = db
        .insertInto("orders")
        .values({ id: 1, total: 10 } as any)
        .toSQL()
      expect(r.sql).toContain('"version"')
      // Default initialVersion is 1 and is emitted as a literal (not a param).
      expect(r.sql).toContain(", 1)")
    })

    it("does not double-apply when caller already provides version", () => {
      const db = sumak({
        dialect: pgDialect(),
        plugins: [new OptimisticLockPlugin({ tables: ["orders"], column: "version" })],
        schema: defineSchema({
          tables: {
            orders: { id: serial().primaryKey(), version: integer() },
          },
        }),
      })
      const r = db
        .insertInto("orders")
        .values({ id: 1, version: 7 } as any)
        .toSQL()
      // Caller-provided version wins — no duplicate column.
      expect((r.sql.match(/"version"/g) ?? []).length).toBe(1)
    })

    it("respects custom initialVersion", () => {
      const db = sumak({
        dialect: pgDialect(),
        plugins: [
          new OptimisticLockPlugin({ tables: ["orders"], column: "version", initialVersion: 42 }),
        ],
        schema: defineSchema({
          tables: { orders: { id: serial().primaryKey(), version: integer() } },
        }),
      })
      const r = db
        .insertInto("orders")
        .values({ id: 1 } as any)
        .toSQL()
      expect(r.sql).toContain("42")
    })
  })

  describe("MySQL DELETE with JOIN emits correct multi-table form", () => {
    const deleteOrders = (extra: Partial<DeleteNode>, alias?: string): DeleteNode => ({
      ...createDeleteNode(tableRef("orders", alias)),
      ...extra,
    })
    const joinUsers = (target: string): JoinNode => ({
      type: "join",
      joinType: "INNER",
      table: tableRef("users"),
      on: eq(col("id", "users"), col("user_id", target)),
    })

    it("`DELETE t FROM t INNER JOIN u …` (not DELETE FROM t INNER JOIN)", () => {
      const node = deleteOrders({ joins: [joinUsers("orders")] })
      const r = new MysqlPrinter().print(node)
      expect(r.sql).toMatch(/^DELETE `orders` FROM `orders` INNER JOIN/)
    })

    it("DELETE ... USING is a CROSS JOIN on MySQL", () => {
      const node = deleteOrders({ using: tableRef("users") })
      expect(new MysqlPrinter().print(node).sql).toBe(
        "DELETE `orders` FROM `orders` CROSS JOIN `users`",
      )
    })

    it("aliased target: DELETE o FROM orders AS o INNER JOIN …", () => {
      const node = deleteOrders({ joins: [joinUsers("o")] }, "o")
      const r = new MysqlPrinter().print(node)
      // Target identifier in DELETE must match the alias, not the bare name.
      expect(r.sql).toMatch(/^DELETE `o` FROM `orders` AS `o` INNER JOIN/)
    })

    it("SQLite multi-table DELETE (USING or JOIN) is an EXISTS", () => {
      const node1 = deleteOrders({ using: tableRef("users") })
      expect(new SqlitePrinter().print(node1).sql).toBe(
        'DELETE FROM "orders" WHERE EXISTS (SELECT 1 FROM "users")',
      )
      const node2 = deleteOrders({ joins: [joinUsers("orders")] })
      expect(new SqlitePrinter().print(node2).sql).toBe(
        'DELETE FROM "orders" WHERE EXISTS (SELECT 1 FROM "users" WHERE ("users"."id" = "orders"."user_id"))',
      )
    })
  })
})
