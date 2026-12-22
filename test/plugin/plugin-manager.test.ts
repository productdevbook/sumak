import { describe, expect, it } from "vitest"

import type { CreateTableNode, CreateViewNode } from "../../src/ast/ddl-nodes.ts"
import { createSelectNode } from "../../src/ast/nodes.ts"
import type { ASTNode, MergeNode, SelectNode } from "../../src/ast/nodes.ts"
import { CreateTableBuilder } from "../../src/builder/ddl/create-table.ts"
import { compileDDL } from "../../src/ddl.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { MultiTenantPlugin } from "../../src/plugin/multi-tenant.ts"
import { PluginManager } from "../../src/plugin/plugin-manager.ts"
import { SoftDeletePlugin } from "../../src/plugin/soft-delete.ts"
import type { SumakPlugin } from "../../src/plugin/types.ts"
import { PgPrinter } from "../../src/printer/pg.ts"
import { integer, serial, text, timestamptz } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { createMergeNode } from "../helpers/nodes.ts"

describe("PluginManager", () => {
  it("says whether any plugin rewrites statements", () => {
    const keep = (node: ASTNode): ASTNode => node
    expect(new PluginManager([]).rewrites()).toBe(false)
    expect(new PluginManager([{ name: "r", transformResult: (rows) => rows }]).rewrites()).toBe(
      false,
    )
    expect(new PluginManager([{ name: "n", transformNode: keep }]).rewrites()).toBe(true)
    expect(new PluginManager([{ name: "t", transformTree: keep }]).rewrites()).toBe(true)
  })

  it("applies transformNode plugins in order", () => {
    const log: string[] = []
    const p1: SumakPlugin = {
      name: "p1",
      transformNode(node: ASTNode) {
        log.push("p1")
        return node
      },
    }
    const p2: SumakPlugin = {
      name: "p2",
      transformNode(node: ASTNode) {
        log.push("p2")
        return node
      },
    }

    const pm = new PluginManager([p1, p2])
    pm.transformNode(createSelectNode())
    expect(log).toEqual(["p1", "p2"])
  })

  it("applies transformResult plugins in order", () => {
    const p1: SumakPlugin = {
      name: "p1",
      transformResult(rows) {
        return rows.map((r) => ({ ...r, p1: true }))
      },
    }
    const pm = new PluginManager([p1])
    const result = pm.transformResult([{ id: 1 }])
    expect(result[0]).toEqual({ id: 1, p1: true })
  })

  it("skips plugins without the relevant method", () => {
    const p1: SumakPlugin = { name: "p1" }
    const pm = new PluginManager([p1])

    const node = createSelectNode()
    expect(pm.transformNode(node)).toBe(node)
    expect(pm.transformResult([{ a: 1 }])).toEqual([{ a: 1 }])
  })
})

describe("PluginManager walks MERGE subquery source", () => {
  it("MultiTenant plugin filters a subquery MERGE source", async () => {
    const { MultiTenantPlugin } = await import("../../src/plugin/multi-tenant.ts")
    const { createSelectNode } = await import("../../src/ast/nodes.ts")
    const plugin = new MultiTenantPlugin({ tables: ["users"], tenantId: 42 })
    const { PluginManager } = await import("../../src/plugin/plugin-manager.ts")
    const pm = new PluginManager([plugin])

    const subSelect = {
      ...createSelectNode(),
      from: { type: "table_ref" as const, name: "users" },
      columns: [{ type: "star" as const }],
    }
    const merge: MergeNode = createMergeNode(
      { type: "table_ref", name: "users" },
      { type: "subquery", query: subSelect },
      "s",
      { type: "literal", value: true },
    )
    merge.whens.push({
      type: "matched",
      action: "update",
      set: [{ column: "name", value: { type: "literal", value: "x" } }],
    })

    const out = pm.transformNode(merge) as MergeNode
    expect(out.source.type).toBe("subquery")
    if (out.source.type !== "subquery") throw new Error("unreachable")
    // Inner subquery SELECT must carry the tenant predicate.
    expect(out.source.query.where).toBeDefined()
  })
})

describe("Plugin walker descends into WHERE/HAVING subqueries", () => {
  const plugin = new MultiTenantPlugin({ tables: ["orders"], tenantId: 42 })
  const pm = new PluginManager([plugin])

  it("WHERE EXISTS (SELECT FROM target) filters the inner SELECT", () => {
    const innerOrders: SelectNode = {
      ...createSelectNode(),
      from: { type: "table_ref", name: "orders" },
      columns: [{ type: "column_ref", column: "id" }],
    }
    const outer: SelectNode = {
      ...createSelectNode(),
      from: { type: "table_ref", name: "products" },
      columns: [{ type: "star" }],
      where: { type: "exists", query: innerOrders, negated: false },
    }
    const transformed = pm.transformNode(outer) as SelectNode
    const r = new PgPrinter().print(transformed)
    // Inner orders SELECT must now carry tenant_id filter.
    expect(r.sql).toContain('FROM "orders" WHERE ("tenant_id" = $1)')
    expect(r.params).toContain(42)
  })

  it("WHERE col IN (SELECT FROM target) filters the inner SELECT", () => {
    const innerOrders: SelectNode = {
      ...createSelectNode(),
      from: { type: "table_ref", name: "orders" },
      columns: [{ type: "column_ref", column: "id" }],
    }
    const outer: SelectNode = {
      ...createSelectNode(),
      from: { type: "table_ref", name: "products" },
      columns: [{ type: "star" }],
      where: {
        type: "in",
        expr: { type: "column_ref", column: "id" },
        values: innerOrders,
        negated: false,
      },
    }
    const transformed = pm.transformNode(outer) as SelectNode
    const r = new PgPrinter().print(transformed)
    expect(r.sql).toContain('FROM "orders" WHERE ("tenant_id" = $1)')
  })

  it("UPDATE ... WHERE EXISTS (SELECT FROM target) filters the inner SELECT", async () => {
    const { createUpdateNode } = await import("../helpers/nodes.ts")
    const innerOrders: SelectNode = {
      ...createSelectNode(),
      from: { type: "table_ref", name: "orders" },
      columns: [{ type: "column_ref", column: "id" }],
    }
    const upd = createUpdateNode({ type: "table_ref", name: "products" })
    upd.set.push({ column: "name", value: { type: "literal", value: "x" } })
    upd.where = { type: "exists", query: innerOrders, negated: false }
    const transformed = pm.transformNode(upd) as typeof upd
    const r = new PgPrinter().print(transformed)
    expect(r.sql).toContain('FROM "orders" WHERE ("tenant_id" = $1)')
  })

  it("DELETE ... WHERE id IN (SELECT FROM target) filters the inner SELECT", async () => {
    const { createDeleteNode } = await import("../helpers/nodes.ts")
    const innerOrders: SelectNode = {
      ...createSelectNode(),
      from: { type: "table_ref", name: "orders" },
      columns: [{ type: "column_ref", column: "id" }],
    }
    const del = createDeleteNode({ type: "table_ref", name: "products" })
    del.where = {
      type: "in",
      expr: { type: "column_ref", column: "id" },
      values: innerOrders,
      negated: false,
    }
    const transformed = pm.transformNode(del) as typeof del
    const r = new PgPrinter().print(transformed)
    expect(r.sql).toContain('FROM "orders" WHERE ("tenant_id" = $1)')
  })

  it("WHERE col = (SELECT scalar FROM target) filters the inner SELECT", () => {
    const innerOrders: SelectNode = {
      ...createSelectNode(),
      from: { type: "table_ref", name: "orders" },
      columns: [{ type: "column_ref", column: "id" }],
    }
    const outer: SelectNode = {
      ...createSelectNode(),
      from: { type: "table_ref", name: "products" },
      columns: [{ type: "star" }],
      where: {
        type: "binary_op",
        op: "=",
        left: { type: "column_ref", column: "id" },
        right: { type: "subquery", query: innerOrders },
      },
    }
    const transformed = pm.transformNode(outer) as SelectNode
    const r = new PgPrinter().print(transformed)
    expect(r.sql).toContain('FROM "orders" WHERE ("tenant_id" = $1)')
  })
})

describe("Plugin walker descends into MERGE ON / WHEN clauses", () => {
  const plugin = new MultiTenantPlugin({ tables: ["users"], tenantId: 42 })
  const pm = new PluginManager([plugin])

  it("MERGE ON EXISTS(SELECT FROM tenant_table) filters the inner SELECT", () => {
    const innerUsers: SelectNode = {
      ...createSelectNode(),
      from: { type: "table_ref", name: "users" },
      columns: [{ type: "literal", value: 1 }],
    }

    const merge: MergeNode = createMergeNode(
      { type: "table_ref", name: "users" },
      { type: "table_ref", name: "staging" },
      "s",
      {
        type: "binary_op",
        op: "AND",
        left: {
          type: "binary_op",
          op: "=",
          left: { type: "column_ref", table: "users", column: "id" },
          right: { type: "column_ref", table: "s", column: "id" },
        },
        right: { type: "exists", query: innerUsers, negated: false },
      },
    )
    merge.whens.push({
      type: "matched",
      action: "update",
      set: [{ column: "name", value: { type: "literal", value: "x" } }],
    })

    const transformed = pm.transformNode(merge) as MergeNode
    const r = new PgPrinter().print(transformed)
    // Inner SELECT on `users` must now carry the tenant filter.
    expect(r.sql).toContain('FROM "users" WHERE ("tenant_id" = $1)')
  })

  it("MERGE WHEN MATCHED AND EXISTS(SELECT FROM tenant_table) filters inner SELECT", () => {
    const innerUsers: SelectNode = {
      ...createSelectNode(),
      from: { type: "table_ref", name: "users" },
      columns: [{ type: "literal", value: 1 }],
    }
    const merge: MergeNode = createMergeNode(
      { type: "table_ref", name: "users" },
      { type: "table_ref", name: "staging" },
      "s",
      {
        type: "binary_op",
        op: "=",
        left: { type: "column_ref", table: "users", column: "id" },
        right: { type: "column_ref", table: "s", column: "id" },
      },
    )
    merge.whens.push({
      type: "matched",
      action: "update",
      condition: { type: "exists", query: innerUsers, negated: false },
      set: [{ column: "name", value: { type: "literal", value: "x" } }],
    })

    const transformed = pm.transformNode(merge) as MergeNode
    const r = new PgPrinter().print(transformed)
    // Inner SELECT body must carry its own tenant predicate —
    // separate from the outer MERGE ON clause's filter.
    expect(r.sql).toMatch(/EXISTS \(SELECT 1 FROM "users" WHERE \("tenant_id" = \$\d+\)\)/)
  })
})

describe("DDL AS SELECT is plugin-walked (CREATE TABLE AS SELECT)", () => {
  it("MultiTenant plugin filters the inner SELECT on CTAS", () => {
    const db = sumak({
      dialect: pgDialect(),
      plugins: [new MultiTenantPlugin({ tables: ["orders"], tenantId: 42 })],
      schema: defineSchema({
        tables: {
          orders: { id: serial().primaryKey(), tenant_id: integer() },
        },
      }),
    })
    const inner = db.selectFrom("orders").selectAll().build()
    const ddl = new CreateTableBuilder("orders_cache").asSelect(inner).build()
    const r = compileDDL(db, ddl)
    expect(r.sql).toContain('WHERE ("tenant_id" = $1)')
    expect(r.params).toContain(42)
  })

  it("SoftDelete plugin filters the inner SELECT on CTAS", () => {
    const db = sumak({
      dialect: pgDialect(),
      plugins: [new SoftDeletePlugin({ tables: ["orders"] })],
      schema: defineSchema({
        tables: {
          orders: {
            id: serial().primaryKey(),
            deleted_at: timestamptz(),
          },
        },
      }),
    })
    const inner = db.selectFrom("orders").selectAll().build()
    const ddl = new CreateTableBuilder("orders_cache").asSelect(inner).build()
    const r = compileDDL(db, ddl)
    expect(r.sql).toContain('"deleted_at" IS NULL')
  })

  it("CREATE VIEW AS SELECT also walks through plugins", () => {
    const db = sumak({
      dialect: pgDialect(),
      plugins: [new MultiTenantPlugin({ tables: ["orders"], tenantId: 7 })],
      schema: defineSchema({
        tables: {
          orders: { id: serial().primaryKey(), tenant_id: integer() },
        },
      }),
    })
    const inner = db.selectFrom("orders").selectAll().build()
    const viewNode: CreateViewNode = {
      type: "create_view",
      name: "tenant_orders",
      asSelect: inner,
    }
    const r = compileDDL(db, viewNode)
    expect(r.sql).toContain('WHERE ("tenant_id" = $1)')
    expect(r.params).toContain(7)
  })

  it("CTAS without plugins still works (no-op pipeline)", () => {
    const db = sumak({
      dialect: pgDialect(),
      schema: defineSchema({
        tables: {
          orders: { id: serial().primaryKey(), name: text() },
        },
      }),
    })
    const inner = db.selectFrom("orders").selectAll().build()
    const ddl: CreateTableNode = new CreateTableBuilder("orders_cache").asSelect(inner).build()
    const r = compileDDL(db, ddl)
    expect(r.sql).toContain("CREATE TABLE")
    expect(r.sql).toContain("SELECT")
    expect(r.sql).toContain("orders")
  })
})
