import { describe, expect, it } from "vitest"

import { col, eq } from "../../src/ast/expression.ts"
import type { DeleteNode, JoinNode } from "../../src/ast/nodes.ts"
import { tableRef } from "../../src/ast/nodes.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { MssqlPrinter } from "../../src/printer/mssql.ts"
import { MysqlPrinter } from "../../src/printer/mysql.ts"
import { PgPrinter } from "../../src/printer/pg.ts"
import { SqlitePrinter } from "../../src/printer/sqlite.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { createDeleteNode, deleteNode } from "../helpers/nodes.ts"

const schema = defineSchema({
  tables: {
    orders: { id: serial().primaryKey(), total: integer(), user_id: integer().notNull() },
    users: { id: serial().primaryKey(), name: text().notNull() },
  },
})

describe("DELETE ... USING (PG)", () => {
  const db = sumak({ dialect: pgDialect(), schema })

  it("DELETE USING builds a using table in the AST", () => {
    const q = db
      .deleteFrom("orders")
      .using("users")
      .where(({ orders, users }) => orders.user_id.eq(users.id))
      .build()
    expect(q.using).toBeDefined()
    expect(q.using).toMatchObject({ type: "table_ref", name: "users" })
  })

  it("DELETE USING in PG", () => {
    const q = db
      .deleteFrom("orders")
      .using("users")
      .where(({ orders, users }) => orders.user_id.eq(users.id))
      .toSQL()
    expect(q.sql).toContain("DELETE FROM")
    expect(q.sql).toContain("USING")
    expect(q.sql).toContain("WHERE")
  })
})

describe("JOIN in DELETE (MySQL pattern)", () => {
  it("DELETE with INNER JOIN", () => {
    const db = sumak({ dialect: mysqlDialect(), schema })
    const q = db
      .deleteFrom("orders")
      .innerJoin("users", ({ orders, users }) => orders.user_id.eq(users.id))
      .where(({ users }) => users.name.eq("Alice"))
      .toSQL()
    // MySQL multi-table DELETE form: `DELETE t FROM t INNER JOIN u …`.
    // Target-table name precedes FROM — the bare `DELETE FROM t JOIN u` form
    // is a MySQL parse error.
    expect(q.sql).toMatch(/DELETE `orders` FROM `orders`/)
    expect(q.sql).toContain("INNER JOIN")
    expect(q.sql).toContain("WHERE")
  })
})

describe("JOIN in UPDATE (MySQL pattern)", () => {
  it("UPDATE with INNER JOIN", () => {
    const db = sumak({ dialect: mysqlDialect(), schema })
    const q = db
      .update("orders")
      .set({ total: 0 })
      .innerJoin("users", ({ orders, users }) => orders.user_id.eq(users.id))
      .where(({ users }) => users.name.eq("Alice"))
      .toSQL()
    expect(q.sql).toContain("UPDATE")
    expect(q.sql).toContain("SET")
    expect(q.sql).toContain("INNER JOIN")
    expect(q.sql).toContain("WHERE")
  })

  it("UPDATE with LEFT JOIN", () => {
    const db = sumak({ dialect: mysqlDialect(), schema })
    const q = db
      .update("orders")
      .set({ total: 0 })
      .leftJoin("users", ({ orders, users }) => orders.user_id.eq(users.id))
      .allRows()
      .toSQL()
    expect(q.sql).toContain("LEFT JOIN")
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

describe("MSSQL DELETE with JOIN uses correct multi-table syntax", () => {
  it("emits `DELETE <target> FROM <target> <joins>`", () => {
    const node = {
      ...deleteNode("users"),
      joins: [
        {
          type: "join" as const,
          joinType: "INNER" as const,
          table: { type: "table_ref" as const, name: "orders" },
          on: eq(col("id", "users"), col("user_id", "orders")),
        },
      ],
    }
    const r = new MssqlPrinter().print(node)
    expect(r.sql).toMatch(/^DELETE \[users\] FROM \[users\] INNER JOIN/)
    expect(r.sql).not.toContain("DELETE FROM [users] INNER JOIN")
  })

  it("aliased target: DELETE [o] FROM [orders] AS [o]", () => {
    const node = {
      ...deleteNode("orders"),
      table: { type: "table_ref" as const, name: "orders", alias: "o" },
      joins: [
        {
          type: "join" as const,
          joinType: "INNER" as const,
          table: { type: "table_ref" as const, name: "users" },
          on: eq(col("id", "users"), col("user_id", "o")),
        },
      ],
    }
    const r = new MssqlPrinter().print(node)
    expect(r.sql).toMatch(/^DELETE \[o\] FROM \[orders\] AS \[o\] INNER JOIN/)
  })

  it("prints `USING` as a CROSS JOIN on MSSQL", () => {
    const node = { ...deleteNode("orders"), using: { type: "table_ref" as const, name: "users" } }
    expect(new MssqlPrinter().print(node).sql).toBe(
      "DELETE [orders] FROM [orders] CROSS JOIN [users]",
    )
  })
})

describe("PG DELETE with JOIN moves the join to USING", () => {
  it("prints innerJoin on DELETE for pg dialect", () => {
    const node = {
      ...deleteNode("orders"),
      joins: [
        {
          type: "join" as const,
          joinType: "INNER" as const,
          table: { type: "table_ref" as const, name: "customers" },
          on: eq(col("customer_id", "orders"), col("id", "customers")),
        },
      ],
    }
    expect(new PgPrinter().print(node).sql).toBe(
      'DELETE FROM "orders" USING "customers" WHERE ("orders"."customer_id" = "customers"."id")',
    )
  })

  it("DELETE ... USING still works on pg", () => {
    const node = {
      ...deleteNode("orders"),
      using: { type: "table_ref" as const, name: "customers" },
      where: eq(col("customer_id", "orders"), col("id", "customers")),
    }
    const r = new PgPrinter().print(node)
    expect(r.sql).toContain("USING")
  })
})
