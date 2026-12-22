import { describe, expect, it } from "vitest"

import { param } from "../../src/ast/expression.ts"
import { createSelectNode, QueryFlags } from "../../src/ast/nodes.ts"
import type {
  ASTNode,
  ColumnRefNode,
  DeleteNode,
  ExpressionNode,
  InsertNode,
  JoinNode,
  MergeNode,
  SelectNode,
  TableRefNode,
  UpdateNode,
} from "../../src/ast/nodes.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { CrossTenantJoinError, RowScopeError } from "../../src/errors.ts"
import { multiTenant } from "../../src/plugin/factories.ts"
import { PluginManager } from "../../src/plugin/plugin-manager.ts"
import { PgPrinter } from "../../src/printer/pg.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import {
  createDeleteNode,
  createInsertNode,
  createMergeNode,
  createUpdateNode,
} from "../helpers/nodes.ts"

const dialects = {
  pg: () => pgDialect(),
  mysql: () => mysqlDialect(),
  sqlite: sqliteDialect,
  mssql: mssqlDialect,
}

const tables = {
  plans: { id: serial().primaryKey(), name: text() },
  orders: {
    id: serial().primaryKey(),
    plan_id: integer(),
    tenant_id: integer(),
    total: integer(),
  },
  lines: {
    id: serial().primaryKey(),
    order_id: integer(),
    tenant_id: integer(),
    qty: integer(),
  },
}

function run(dialect: keyof typeof dialects, node: ASTNode, strict = false) {
  const db = sumak({
    dialect: dialects[dialect](),
    plugins: [multiTenant({ tables: ["orders", "lines"], tenantId: () => 1, strict })],
    schema: defineSchema({ tables: tables }),
  })
  return db.compile(node)
}

const t = (name: string, alias?: string): TableRefNode => ({ type: "table_ref", name, alias })
const c = (column: string, table?: string): ColumnRefNode => ({
  type: "column_ref",
  column,
  table,
})
const bin = (op: string, left: ExpressionNode, right: ExpressionNode): ExpressionNode => ({
  type: "binary_op",
  op,
  left,
  right,
})
const sel = (from: SelectNode["from"], extra: Partial<SelectNode> = {}): SelectNode => ({
  ...createSelectNode(),
  columns: [{ type: "star" }],
  from,
  ...extra,
})
const join = (
  joinType: JoinNode["joinType"],
  table: JoinNode["table"],
  on?: ExpressionNode,
  extra: Partial<JoinNode> = {},
): JoinNode => ({ type: "join", joinType, table, on, ...extra })
const eqCols = (a: ColumnRefNode, b: ColumnRefNode) => bin("=", a, b)
const sub = (query: SelectNode, alias?: string) => ({ type: "subquery" as const, query, alias })
const upd = (table: TableRefNode, extra: Partial<UpdateNode> = {}): UpdateNode => ({
  ...createUpdateNode(table),
  set: [{ column: "total", value: param(0, 5) }],
  allRows: true,
  ...extra,
})
const del = (table: TableRefNode, extra: Partial<DeleteNode> = {}): DeleteNode => ({
  ...createDeleteNode(table),
  allRows: true,
  ...extra,
})
const ins = (table: TableRefNode, extra: Partial<InsertNode> = {}): InsertNode => ({
  ...createInsertNode(table),
  ...extra,
})
const merge = (
  target: TableRefNode,
  source: TableRefNode | ReturnType<typeof sub>,
  whens: MergeNode["whens"],
): MergeNode => ({
  ...createMergeNode(target, source, "s", eqCols(c("id", target.name), c("id", "s"))),
  whens,
})

describe("SELECT: every table in FROM and JOIN is filtered", () => {
  it("unlisted FROM with a listed INNER JOIN", () => {
    const q = run(
      "pg",
      sel(t("plans"), {
        joins: [join("INNER", t("orders"), eqCols(c("plan_id", "orders"), c("id", "plans")))],
      }),
    )
    expect(q.sql).toBe(
      'SELECT * FROM "plans" INNER JOIN "orders" ON (("orders"."plan_id" = "plans"."id") AND ("orders"."tenant_id" = $1))',
    )
    expect(q.params).toEqual([1])
  })

  it("a lone listed FROM keeps the unqualified filter", () => {
    const q = run("pg", sel(t("orders")))
    expect(q.sql).toBe('SELECT * FROM "orders" WHERE ("tenant_id" = $1)')
    expect(q.params).toEqual([1])
  })

  it("FROM a subquery with a listed JOIN", () => {
    const q = run(
      "pg",
      sel(sub(sel(t("plans"), { limit: param(0, 5) }), "p"), {
        joins: [join("INNER", t("orders"), eqCols(c("plan_id", "orders"), c("id", "p")))],
      }),
    )
    expect(q.sql).toBe(
      'SELECT * FROM (SELECT * FROM "plans" LIMIT $1) AS "p" INNER JOIN "orders" ON (("orders"."plan_id" = "p"."id") AND ("orders"."tenant_id" = $2))',
    )
    expect(q.params).toEqual([5, 1])
  })

  it("no FROM with a listed JOIN", () => {
    const q = run(
      "pg",
      sel(undefined, { joins: [join("INNER", t("orders"), eqCols(c("a"), c("b")))] }),
    )
    expect(q.sql).toBe(
      'SELECT * INNER JOIN "orders" ON (("a" = "b") AND ("orders"."tenant_id" = $1))',
    )
    expect(q.params).toEqual([1])
  })

  it("listed FROM and listed LEFT JOIN", () => {
    const q = run(
      "pg",
      sel(t("orders"), {
        joins: [join("LEFT", t("lines"), eqCols(c("order_id", "lines"), c("id", "orders")))],
      }),
    )
    expect(q.sql).toBe(
      'SELECT * FROM "orders" LEFT JOIN "lines" ON (("lines"."order_id" = "orders"."id") AND ("lines"."tenant_id" = $1)) WHERE ("orders"."tenant_id" = $2)',
    )
    expect(q.params).toEqual([1, 1])
  })

  it("aliased tables are qualified by their alias", () => {
    const q = run(
      "pg",
      sel(t("orders", "o"), {
        joins: [join("INNER", t("lines", "l"), eqCols(c("order_id", "l"), c("id", "o")))],
      }),
    )
    expect(q.sql).toBe(
      'SELECT * FROM "orders" AS "o" INNER JOIN "lines" AS "l" ON (("l"."order_id" = "o"."id") AND ("l"."tenant_id" = $1)) WHERE ("o"."tenant_id" = $2)',
    )
    expect(q.params).toEqual([1, 1])
  })

  it("CTE body", () => {
    const q = run(
      "pg",
      sel(t("plans"), { ctes: [{ name: "x", recursive: false, query: sel(t("orders")) }] }),
    )
    expect(q.sql).toBe(
      'WITH "x" AS (SELECT * FROM "orders" WHERE ("tenant_id" = $1)) SELECT * FROM "plans"',
    )
    expect(q.params).toEqual([1])
  })

  it("set operation branch", () => {
    const q = run("pg", sel(t("plans"), { setOp: { op: "UNION", query: sel(t("orders")) } }))
    expect(q.sql).toBe(
      'SELECT * FROM "plans" UNION SELECT * FROM "orders" WHERE ("tenant_id" = $1)',
    )
    expect(q.params).toEqual([1])
  })

  it("EXISTS subquery", () => {
    const q = run(
      "pg",
      sel(t("plans"), { where: { type: "exists", negated: false, query: sel(t("orders")) } }),
    )
    expect(q.sql).toBe(
      'SELECT * FROM "plans" WHERE (EXISTS (SELECT * FROM "orders" WHERE ("tenant_id" = $1)))',
    )
    expect(q.params).toEqual([1])
  })

  it("IN subquery", () => {
    const q = run(
      "pg",
      sel(t("plans"), {
        where: {
          type: "in",
          negated: false,
          expr: c("id"),
          values: sel(t("orders"), { columns: [c("plan_id")] }),
        },
      }),
    )
    expect(q.sql).toBe(
      'SELECT * FROM "plans" WHERE ("id" IN (SELECT "plan_id" FROM "orders" WHERE ("tenant_id" = $1)))',
    )
    expect(q.params).toEqual([1])
  })

  it("scalar subquery in the projection", () => {
    const q = run(
      "pg",
      sel(t("plans"), { columns: [sub(sel(t("orders"), { columns: [c("total")] }), "t")] }),
    )
    expect(q.sql).toBe(
      'SELECT (SELECT "total" FROM "orders" WHERE ("tenant_id" = $1)) AS "t" FROM "plans"',
    )
    expect(q.params).toEqual([1])
  })

  it("LATERAL join subquery", () => {
    const q = run(
      "pg",
      sel(t("plans"), {
        joins: [
          join(
            "INNER",
            sub(sel(t("orders")), "x"),
            { type: "literal", value: true },
            { lateral: true },
          ),
        ],
      }),
    )
    expect(q.sql).toBe(
      'SELECT * FROM "plans" INNER JOIN LATERAL (SELECT * FROM "orders" WHERE ("tenant_id" = $1)) AS "x" ON TRUE',
    )
    expect(q.params).toEqual([1])
  })
})

describe("SELECT: outer joins use a derived table", () => {
  it("RIGHT JOIN of a listed table", () => {
    const q = run(
      "pg",
      sel(t("plans"), {
        joins: [join("RIGHT", t("orders"), eqCols(c("plan_id", "orders"), c("id", "plans")))],
      }),
    )
    expect(q.sql).toBe(
      'SELECT * FROM "plans" RIGHT JOIN (SELECT * FROM "orders" WHERE ("orders"."tenant_id" = $1)) AS "orders" ON ("orders"."plan_id" = "plans"."id")',
    )
    expect(q.params).toEqual([1])
  })

  it("listed FROM before a RIGHT JOIN", () => {
    const q = run(
      "pg",
      sel(t("orders"), {
        joins: [join("RIGHT", t("plans"), eqCols(c("plan_id", "orders"), c("id", "plans")))],
      }),
    )
    expect(q.sql).toBe(
      'SELECT * FROM (SELECT * FROM "orders" WHERE ("orders"."tenant_id" = $1)) AS "orders" RIGHT JOIN "plans" ON ("orders"."plan_id" = "plans"."id")',
    )
    expect(q.params).toEqual([1])
  })

  it("FULL JOIN filters both sides", () => {
    const q = run(
      "pg",
      sel(t("orders"), {
        joins: [join("FULL", t("lines"), eqCols(c("order_id", "lines"), c("id", "orders")))],
      }),
    )
    expect(q.sql).toBe(
      'SELECT * FROM (SELECT * FROM "orders" WHERE ("orders"."tenant_id" = $1)) AS "orders" FULL JOIN (SELECT * FROM "lines" WHERE ("lines"."tenant_id" = $2)) AS "lines" ON ("lines"."order_id" = "orders"."id")',
    )
    expect(q.params).toEqual([1, 1])
  })

  it("derived table keeps the alias", () => {
    const q = run(
      "pg",
      sel(t("plans"), {
        joins: [join("RIGHT", t("orders", "o"), eqCols(c("plan_id", "o"), c("id", "plans")))],
      }),
    )
    expect(q.sql).toBe(
      'SELECT * FROM "plans" RIGHT JOIN (SELECT * FROM "orders" WHERE ("orders"."tenant_id" = $1)) AS "o" ON ("o"."plan_id" = "plans"."id")',
    )
    expect(q.params).toEqual([1])
  })

  it("CROSS JOIN has no ON, so it takes a derived table", () => {
    const q = run("pg", sel(t("plans"), { joins: [join("CROSS", t("orders"))] }))
    expect(q.sql).toBe(
      'SELECT * FROM "plans" CROSS JOIN (SELECT * FROM "orders" WHERE ("orders"."tenant_id" = $1)) AS "orders"',
    )
    expect(q.params).toEqual([1])
  })

  it("a LEFT JOIN keeps the predicate in ON, a later RIGHT JOIN derives the FROM", () => {
    const q = run(
      "pg",
      sel(t("orders"), {
        joins: [
          join("LEFT", t("lines"), eqCols(c("order_id", "lines"), c("id", "orders"))),
          join("RIGHT", t("plans"), eqCols(c("plan_id", "orders"), c("id", "plans"))),
        ],
      }),
    )
    expect(q.sql).toBe(
      'SELECT * FROM (SELECT * FROM "orders" WHERE ("orders"."tenant_id" = $1)) AS "orders" LEFT JOIN "lines" ON (("lines"."order_id" = "orders"."id") AND ("lines"."tenant_id" = $2)) RIGHT JOIN "plans" ON ("orders"."plan_id" = "plans"."id")',
    )
    expect(q.params).toEqual([1, 1])
  })
})

describe("strict mode", () => {
  it("listed FROM with an unlisted JOIN throws", () => {
    expect(() =>
      run(
        "pg",
        sel(t("orders"), {
          joins: [join("INNER", t("plans"), eqCols(c("plan_id", "orders"), c("id", "plans")))],
        }),
        true,
      ),
    ).toThrow(CrossTenantJoinError)
  })

  it("unlisted FROM with a listed JOIN throws", () => {
    expect(() =>
      run(
        "pg",
        sel(t("plans"), {
          joins: [join("INNER", t("orders"), eqCols(c("plan_id", "orders"), c("id", "plans")))],
        }),
        true,
      ),
    ).toThrow(CrossTenantJoinError)
  })

  it("a listed JOIN behind a subquery FROM beside an unlisted JOIN throws", () => {
    expect(() =>
      run(
        "pg",
        sel(sub(sel(t("lines")), "x"), {
          joins: [
            join("INNER", t("orders"), eqCols(c("plan_id", "orders"), c("id", "plans"))),
            join("INNER", t("plans"), eqCols(c("plan_id", "orders"), c("id", "plans"))),
          ],
        }),
        true,
      ),
    ).toThrow(CrossTenantJoinError)
  })

  it("crossTenant skips only the throw, listed tables stay filtered", () => {
    const q = run(
      "pg",
      sel(t("plans"), {
        flags: QueryFlags.CrossTenantOptOut,
        joins: [join("INNER", t("orders"), eqCols(c("plan_id", "orders"), c("id", "plans")))],
      }),
      true,
    )
    expect(q.sql).toBe(
      'SELECT * FROM "plans" INNER JOIN "orders" ON (("orders"."plan_id" = "plans"."id") AND ("orders"."tenant_id" = $1))',
    )
    expect(q.params).toEqual([1])
  })

  it("only listed tables never throws", () => {
    const q = run(
      "pg",
      sel(t("orders"), {
        joins: [join("INNER", t("lines"), eqCols(c("order_id", "lines"), c("id", "orders")))],
      }),
      true,
    )
    expect(q.sql).toBe(
      'SELECT * FROM "orders" INNER JOIN "lines" ON (("lines"."order_id" = "orders"."id") AND ("lines"."tenant_id" = $1)) WHERE ("orders"."tenant_id" = $2)',
    )
    expect(q.params).toEqual([1, 1])
  })
})

describe("UPDATE and DELETE with other tables", () => {
  it("UPDATE ... FROM a listed table qualifies both", () => {
    const q = run(
      "pg",
      upd(t("orders"), {
        from: t("lines"),
        where: eqCols(c("order_id", "lines"), c("id", "orders")),
      }),
    )
    expect(q.sql).toBe(
      'UPDATE "orders" SET "total" = $1 FROM "lines" WHERE ((("lines"."order_id" = "orders"."id") AND ("orders"."tenant_id" = $2)) AND ("lines"."tenant_id" = $3))',
    )
    expect(q.params).toEqual([5, 1, 1])
  })

  it("UPDATE of an unlisted table FROM a listed one", () => {
    const q = run(
      "pg",
      upd(t("plans"), {
        from: t("orders"),
        where: eqCols(c("plan_id", "orders"), c("id", "plans")),
      }),
    )
    expect(q.sql).toBe(
      'UPDATE "plans" SET "total" = $1 FROM "orders" WHERE (("orders"."plan_id" = "plans"."id") AND ("orders"."tenant_id" = $2))',
    )
    expect(q.params).toEqual([5, 1])
  })

  it("UPDATE ... JOIN (MySQL)", () => {
    const q = run(
      "mysql",
      upd(t("orders"), {
        joins: [join("INNER", t("lines"), eqCols(c("order_id", "lines"), c("id", "orders")))],
      }),
    )
    expect(q.sql).toBe(
      "UPDATE `orders` INNER JOIN `lines` ON ((`lines`.`order_id` = `orders`.`id`) AND (`lines`.`tenant_id` = ?)) SET `orders`.`total` = ? WHERE (`orders`.`tenant_id` = ?)",
    )
    expect(q.params).toEqual([1, 5, 1])
  })

  it("UPDATE ... RIGHT JOIN a listed table derives it (MySQL)", () => {
    const q = run(
      "mysql",
      upd(t("plans"), {
        joins: [join("RIGHT", t("orders"), eqCols(c("plan_id", "orders"), c("id", "plans")))],
      }),
    )
    expect(q.sql).toBe(
      "UPDATE `plans` RIGHT JOIN (SELECT * FROM `orders` WHERE (`orders`.`tenant_id` = ?)) AS `orders` ON (`orders`.`plan_id` = `plans`.`id`) SET `plans`.`total` = ?",
    )
    expect(q.params).toEqual([1, 5])
  })

  it("UPDATE ... FROM a listed table before a RIGHT JOIN throws", () => {
    expect(() =>
      run(
        "pg",
        upd(t("plans"), {
          from: t("orders"),
          joins: [join("RIGHT", t("lines"), eqCols(c("order_id", "lines"), c("id", "orders")))],
        }),
      ),
    ).toThrow(RowScopeError)
  })

  it("DELETE ... USING a listed table", () => {
    const q = run(
      "pg",
      del(t("orders"), {
        using: t("lines"),
        where: eqCols(c("order_id", "lines"), c("id", "orders")),
      }),
    )
    expect(q.sql).toBe(
      'DELETE FROM "orders" USING "lines" WHERE ((("lines"."order_id" = "orders"."id") AND ("orders"."tenant_id" = $1)) AND ("lines"."tenant_id" = $2))',
    )
    expect(q.params).toEqual([1, 1])
  })

  it("DELETE of an unlisted table USING a listed one", () => {
    const q = run(
      "pg",
      del(t("plans"), {
        using: t("orders"),
        where: eqCols(c("plan_id", "orders"), c("id", "plans")),
      }),
    )
    expect(q.sql).toBe(
      'DELETE FROM "plans" USING "orders" WHERE (("orders"."plan_id" = "plans"."id") AND ("orders"."tenant_id" = $1))',
    )
    expect(q.params).toEqual([1])
  })

  it("DELETE ... JOIN (MySQL)", () => {
    const q = run(
      "mysql",
      del(t("orders"), {
        joins: [join("INNER", t("lines"), eqCols(c("order_id", "lines"), c("id", "orders")))],
      }),
    )
    expect(q.sql).toBe(
      "DELETE `orders` FROM `orders` INNER JOIN `lines` ON ((`lines`.`order_id` = `orders`.`id`) AND (`lines`.`tenant_id` = ?)) WHERE (`orders`.`tenant_id` = ?)",
    )
    expect(q.params).toEqual([1, 1])
  })

  it("DELETE ... JOIN (MSSQL)", () => {
    const q = run(
      "mssql",
      del(t("orders"), {
        joins: [join("INNER", t("lines"), eqCols(c("order_id", "lines"), c("id", "orders")))],
      }),
    )
    expect(q.sql).toBe(
      "DELETE [orders] FROM [orders] INNER JOIN [lines] ON (([lines].[order_id] = [orders].[id]) AND ([lines].[tenant_id] = @p0)) WHERE ([orders].[tenant_id] = @p1)",
    )
    expect(q.params).toEqual([1, 1])
  })

  it("a single-table UPDATE keeps the unqualified filter", () => {
    const q = run("pg", upd(t("orders"), { where: bin("=", c("id"), param(0, 7)) }))
    expect(q.sql).toBe(
      'UPDATE "orders" SET "total" = $1 WHERE (("id" = $2) AND ("tenant_id" = $3))',
    )
    expect(q.params).toEqual([5, 7, 1])
  })
})

describe("writes of the tenant column", () => {
  it("UPDATE SET tenant_id to another tenant throws", () => {
    expect(() =>
      run("pg", upd(t("orders"), { set: [{ column: "tenant_id", value: param(0, 2) }] })),
    ).toThrow(RowScopeError)
    expect(() =>
      run("pg", upd(t("orders"), { set: [{ column: "tenant_id", value: param(0, 2) }] })),
    ).toThrow(/writes tenant_id/)
  })

  it("UPDATE SET tenant_id to an expression throws", () => {
    expect(() =>
      run(
        "pg",
        upd(t("orders"), { set: [{ column: "tenant_id", value: c("tenant_id", "lines") }] }),
      ),
    ).toThrow(RowScopeError)
  })

  it("UPDATE SET tenant_id to the current tenant is allowed", () => {
    const q = run("pg", upd(t("orders"), { set: [{ column: "tenant_id", value: param(0, 1) }] }))
    expect(q.sql).toBe('UPDATE "orders" SET "tenant_id" = $1 WHERE ("tenant_id" = $2)')
    expect(q.params).toEqual([1, 1])
  })

  it("INSERT naming tenant_id with another tenant throws", () => {
    expect(() =>
      run(
        "pg",
        ins(t("orders"), { columns: ["total", "tenant_id"], values: [[param(0, 1), param(0, 2)]] }),
      ),
    ).toThrow(RowScopeError)
  })

  it("INSERT naming tenant_id with the current tenant does not repeat it", () => {
    const q = run(
      "pg",
      ins(t("orders"), { columns: ["total", "tenant_id"], values: [[param(0, 1), param(0, 1)]] }),
    )
    expect(q.sql).toBe('INSERT INTO "orders" ("total", "tenant_id") VALUES ($1, $2)')
    expect(q.params).toEqual([1, 1])
  })

  it("every row of a multi-row INSERT is checked", () => {
    expect(() =>
      run(
        "pg",
        ins(t("orders"), { columns: ["tenant_id"], values: [[param(0, 1)], [param(0, 2)]] }),
      ),
    ).toThrow(RowScopeError)
  })

  it("DO UPDATE SET tenant_id to another tenant throws", () => {
    expect(() =>
      run(
        "pg",
        ins(t("orders"), {
          columns: ["id"],
          values: [[param(0, 1)]],
          onConflict: {
            columns: ["id"],
            action: { set: [{ column: "tenant_id", value: param(0, 2) }] },
          },
        }),
      ),
    ).toThrow(RowScopeError)
  })

  it("ON DUPLICATE KEY UPDATE tenant_id to another tenant throws", () => {
    expect(() =>
      run(
        "mysql",
        ins(t("orders"), {
          columns: ["id"],
          values: [[param(0, 1)]],
          onDuplicateKeyUpdate: [{ column: "tenant_id", value: param(0, 2) }],
        }),
      ),
    ).toThrow(RowScopeError)
  })

  it("MERGE matched update of tenant_id throws", () => {
    expect(() =>
      run(
        "pg",
        merge(t("orders"), t("plans"), [
          { type: "matched", action: "update", set: [{ column: "tenant_id", value: param(0, 2) }] },
        ]),
      ),
    ).toThrow(RowScopeError)
  })

  it("MERGE insert naming tenant_id with another tenant throws", () => {
    expect(() =>
      run(
        "pg",
        merge(t("orders"), t("plans"), [
          { type: "not_matched", columns: ["tenant_id"], values: [param(0, 2)] },
        ]),
      ),
    ).toThrow(RowScopeError)
  })

  it("MERGE insert naming tenant_id with the current tenant does not repeat it", () => {
    const q = run(
      "pg",
      merge(t("orders"), t("plans"), [
        {
          type: "not_matched",
          columns: ["total", "tenant_id"],
          values: [param(0, 4), param(0, 1)],
        },
      ]),
    )
    expect(q.sql).toBe(
      'MERGE INTO "orders" USING "plans" AS "s" ON (("orders"."id" = "s"."id") AND ("orders"."tenant_id" = $1)) WHEN NOT MATCHED THEN INSERT ("total", "tenant_id") VALUES ($2, $3)',
    )
    expect(q.params).toEqual([1, 4, 1])
  })
})

describe("upserts", () => {
  it("ON CONFLICT DO UPDATE is guarded by the target tenant (PG)", () => {
    const q = run(
      "pg",
      ins(t("orders"), {
        columns: ["id", "total"],
        values: [[param(0, 1), param(0, 5)]],
        onConflict: { columns: ["id"], action: { set: [{ column: "total", value: param(0, 9) }] } },
      }),
    )
    expect(q.sql).toBe(
      'INSERT INTO "orders" ("id", "total", "tenant_id") VALUES ($1, $2, $3) ON CONFLICT ("id") DO UPDATE SET "total" = $4 WHERE ("orders"."tenant_id" = $5)',
    )
    expect(q.params).toEqual([1, 5, 1, 9, 1])
  })

  it("ON CONFLICT DO UPDATE is guarded by the target tenant (SQLite)", () => {
    const q = run(
      "sqlite",
      ins(t("orders"), {
        columns: ["id", "total"],
        values: [[param(0, 1), param(0, 5)]],
        onConflict: { columns: ["id"], action: { set: [{ column: "total", value: param(0, 9) }] } },
      }),
    )
    expect(q.sql).toBe(
      'INSERT INTO "orders" ("id", "total", "tenant_id") VALUES (?, ?, ?) ON CONFLICT ("id") DO UPDATE SET "total" = ? WHERE ("orders"."tenant_id" = ?)',
    )
    expect(q.params).toEqual([1, 5, 1, 9, 1])
  })

  it("the guard is ANDed with an existing WHERE and uses the alias", () => {
    const q = run(
      "pg",
      ins(t("orders", "o"), {
        columns: ["id", "total"],
        values: [[param(0, 1), param(0, 5)]],
        onConflict: {
          columns: ["id"],
          action: { set: [{ column: "total", value: param(0, 9) }] },
          where: bin(">", c("total", "orders"), param(0, 0)),
        },
      }),
    )
    expect(q.sql).toBe(
      'INSERT INTO "orders" AS "o" ("id", "total", "tenant_id") VALUES ($1, $2, $3) ON CONFLICT ("id") DO UPDATE SET "total" = $4 WHERE (("orders"."total" > $5) AND ("o"."tenant_id" = $6))',
    )
    expect(q.params).toEqual([1, 5, 1, 9, 0, 1])
  })

  it("ON CONFLICT DO NOTHING needs no guard", () => {
    const q = run(
      "pg",
      ins(t("orders"), {
        columns: ["id"],
        values: [[param(0, 1)]],
        onConflict: { columns: ["id"], action: "nothing" },
      }),
    )
    expect(q.sql).toBe(
      'INSERT INTO "orders" ("id", "tenant_id") VALUES ($1, $2) ON CONFLICT ("id") DO NOTHING',
    )
    expect(q.params).toEqual([1, 1])
  })

  it("ON DUPLICATE KEY UPDATE assigns only inside the tenant (MySQL)", () => {
    const q = run(
      "mysql",
      ins(t("orders"), {
        columns: ["id", "total"],
        values: [[param(0, 1), param(0, 5)]],
        onDuplicateKeyUpdate: [
          { column: "total", value: param(0, 9) },
          { column: "plan_id", value: param(0, 3) },
        ],
      }),
    )
    expect(q.sql).toBe(
      "INSERT INTO `orders` (`id`, `total`, `tenant_id`) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE `total` = CASE WHEN (`tenant_id` = ?) THEN ? ELSE `total` END, `plan_id` = CASE WHEN (`tenant_id` = ?) THEN ? ELSE `plan_id` END",
    )
    expect(q.params).toEqual([1, 5, 1, 1, 9, 1, 3])
  })

  it("ON DUPLICATE KEY UPDATE after INSERT ... SELECT qualifies the columns (MySQL)", () => {
    const q = run(
      "mysql",
      ins(t("orders"), {
        columns: ["plan_id", "total"],
        source: sel(t("plans"), { columns: [c("id"), c("id")] }),
        onDuplicateKeyUpdate: [{ column: "total", value: param(0, 9) }],
      }),
    )
    expect(q.sql).toBe(
      "INSERT INTO `orders` (`plan_id`, `total`, `tenant_id`) SELECT `id`, `id`, ? FROM `plans` ON DUPLICATE KEY UPDATE `total` = CASE WHEN (`orders`.`tenant_id` = ?) THEN ? ELSE `orders`.`total` END",
    )
    expect(q.params).toEqual([1, 1, 9])
  })

  describe("the update never assigns the tenant column, whichever id it writes", () => {
    const reason = "the tenant column cannot be assigned in an upsert's update"
    const onConflict = (id: number): InsertNode["onConflict"] => ({
      columns: ["id"],
      action: {
        set: [
          { column: "tenant_id", value: param(0, id) },
          { column: "total", value: param(0, 9) },
        ],
      },
    })
    const set = (id: number) => [{ column: "tenant_id", value: param(0, id) }]
    const row = { columns: ["id"], values: [[param(0, 1)]] }
    const cases: [string, keyof typeof dialects, (id: number) => ASTNode][] = [
      ["DO UPDATE (PG)", "pg", (id) => ins(t("orders"), { ...row, onConflict: onConflict(id) })],
      [
        "DO UPDATE (SQLite)",
        "sqlite",
        (id) => ins(t("orders"), { ...row, onConflict: onConflict(id) }),
      ],
      [
        "ON DUPLICATE KEY UPDATE (MySQL)",
        "mysql",
        (id) => ins(t("orders"), { ...row, onDuplicateKeyUpdate: set(id) }),
      ],
      ...(["pg", "mssql"] as const).flatMap(
        (d): [string, "pg" | "mssql", (id: number) => ASTNode][] => [
          [
            `MERGE WHEN MATCHED (${d})`,
            d,
            (id) =>
              merge(t("orders"), t("plans"), [{ type: "matched", action: "update", set: set(id) }]),
          ],
          [
            `MERGE WHEN NOT MATCHED BY SOURCE (${d})`,
            d,
            (id) =>
              merge(t("orders"), t("plans"), [
                { type: "not_matched_by_source", action: "update", set: set(id) },
              ]),
          ],
        ],
      ),
    ]
    it.each(cases)("%s", (_, dialect, node) => {
      for (const id of [1, 2]) {
        expect(() => run(dialect, node(id))).toThrow(
          new RowScopeError({ plugin: "multiTenant", table: "orders", reason }),
        )
      }
    })
  })

  it("doNothing() on a key that starts with the tenant column (MySQL)", () => {
    const q = run(
      "mysql",
      ins(t("orders"), {
        columns: ["id"],
        values: [[param(0, 1)]],
        onDuplicateKeyUpdate: [{ column: "tenant_id", value: c("tenant_id") }],
      }),
    )
    expect(q.sql).toBe(
      "INSERT INTO `orders` (`id`, `tenant_id`) VALUES (?, ?) ON DUPLICATE KEY UPDATE `tenant_id` = CASE WHEN (`tenant_id` = ?) THEN `tenant_id` ELSE `tenant_id` END",
    )
  })

  it("INSERT OR REPLACE on a listed table throws (SQLite)", () => {
    expect(() =>
      run(
        "sqlite",
        ins(t("orders"), {
          insertMode: "INSERT OR REPLACE",
          columns: ["id"],
          values: [[param(0, 1)]],
        }),
      ),
    ).toThrow(RowScopeError)
    expect(() =>
      run(
        "sqlite",
        ins(t("orders"), {
          insertMode: "INSERT OR REPLACE",
          columns: ["id"],
          values: [[param(0, 1)]],
        }),
      ),
    ).toThrow(/INSERT OR REPLACE/)
  })

  it("INSERT OR IGNORE is unaffected", () => {
    const q = run(
      "sqlite",
      ins(t("orders"), {
        insertMode: "INSERT OR IGNORE",
        columns: ["id"],
        values: [[param(0, 1)]],
      }),
    )
    expect(q.sql).toBe('INSERT OR IGNORE INTO "orders" ("id", "tenant_id") VALUES (?, ?)')
    expect(q.params).toEqual([1, 1])
  })
})

describe("INSERT ... SELECT and DEFAULT VALUES", () => {
  it("the tenant id joins the projection (PG)", () => {
    const q = run(
      "pg",
      ins(t("orders"), {
        columns: ["plan_id", "total"],
        source: sel(t("plans"), { columns: [c("id"), c("id")] }),
      }),
    )
    expect(q.sql).toBe(
      'INSERT INTO "orders" ("plan_id", "total", "tenant_id") SELECT "id", "id", $1 FROM "plans"',
    )
    expect(q.params).toEqual([1])
  })

  it("the tenant id joins the projection (MySQL)", () => {
    const q = run(
      "mysql",
      ins(t("orders"), {
        columns: ["plan_id", "total"],
        source: sel(t("plans"), { columns: [c("id"), c("id")] }),
      }),
    )
    expect(q.sql).toBe(
      "INSERT INTO `orders` (`plan_id`, `total`, `tenant_id`) SELECT `id`, `id`, ? FROM `plans`",
    )
    expect(q.params).toEqual([1])
  })

  it("the tenant id joins the projection (SQLite)", () => {
    const q = run(
      "sqlite",
      ins(t("orders"), {
        columns: ["plan_id", "total"],
        source: sel(t("plans"), { columns: [c("id"), c("id")] }),
      }),
    )
    expect(q.sql).toBe(
      'INSERT INTO "orders" ("plan_id", "total", "tenant_id") SELECT "id", "id", ? FROM "plans"',
    )
    expect(q.params).toEqual([1])
  })

  it("the tenant id joins the projection (MSSQL)", () => {
    const q = run(
      "mssql",
      ins(t("orders"), {
        columns: ["plan_id", "total"],
        source: sel(t("plans"), { columns: [c("id"), c("id")] }),
      }),
    )
    expect(q.sql).toBe(
      "INSERT INTO [orders] ([plan_id], [total], [tenant_id]) SELECT [id], [id], @p0 FROM [plans]",
    )
    expect(q.params).toEqual([1])
  })

  it("the source SELECT is filtered too", () => {
    const q = run(
      "pg",
      ins(t("orders"), {
        columns: ["plan_id", "total"],
        source: sel(t("orders"), { columns: [c("plan_id"), c("total")] }),
      }),
    )
    expect(q.sql).toBe(
      'INSERT INTO "orders" ("plan_id", "total", "tenant_id") SELECT "plan_id", "total", $1 FROM "orders" WHERE ("tenant_id" = $2)',
    )
    expect(q.params).toEqual([1, 1])
  })

  it("a set operation is wrapped so the target column types the tenant id", () => {
    const q = run(
      "pg",
      ins(t("orders"), {
        columns: ["plan_id", "total"],
        source: sel(t("plans"), {
          columns: [c("id"), c("id")],
          setOp: { op: "UNION ALL", query: sel(t("plans"), { columns: [c("id"), c("id")] }) },
        }),
      }),
    )
    expect(q.sql).toBe(
      'INSERT INTO "orders" ("plan_id", "total", "tenant_id") SELECT "src".*, $1 FROM (SELECT "id", "id" FROM "plans" UNION ALL SELECT "id", "id" FROM "plans") AS "src"',
    )
    expect(q.params).toEqual([1])
  })

  it("a SELECT that already projects the current tenant is left alone", () => {
    const q = run(
      "pg",
      ins(t("orders"), {
        columns: ["total", "tenant_id"],
        source: sel(t("plans"), { columns: [c("id"), param(0, 1)] }),
      }),
    )
    expect(q.sql).toBe('INSERT INTO "orders" ("total", "tenant_id") SELECT "id", $1 FROM "plans"')
    expect(q.params).toEqual([1])
  })

  it("a SELECT that projects another tenant throws", () => {
    expect(() =>
      run(
        "pg",
        ins(t("orders"), {
          columns: ["total", "tenant_id"],
          source: sel(t("plans"), { columns: [c("id"), c("id")] }),
        }),
      ),
    ).toThrow(RowScopeError)
  })

  it("SELECT * throws", () => {
    expect(() =>
      run("pg", ins(t("orders"), { columns: ["plan_id", "total"], source: sel(t("plans")) })),
    ).toThrow(RowScopeError)
    expect(() =>
      run("pg", ins(t("orders"), { columns: ["plan_id", "total"], source: sel(t("plans")) })),
    ).toThrow(/SELECT \*/)
  })

  it("a projection that does not match the column count throws", () => {
    expect(() =>
      run(
        "pg",
        ins(t("orders"), {
          columns: ["plan_id", "total"],
          source: sel(t("plans"), { columns: [c("id")] }),
        }),
      ),
    ).toThrow(RowScopeError)
  })

  it("a branch that does not match throws", () => {
    expect(() =>
      run(
        "pg",
        ins(t("orders"), {
          columns: ["plan_id", "total"],
          source: sel(t("plans"), {
            columns: [c("id"), c("id")],
            setOp: { op: "UNION", query: sel(t("plans")) },
          }),
        }),
      ),
    ).toThrow(RowScopeError)
  })

  it("no column list throws", () => {
    expect(() =>
      run("pg", ins(t("orders"), { source: sel(t("plans"), { columns: [c("id")] }) })),
    ).toThrow(RowScopeError)
  })

  it("VALUES without a column list throws", () => {
    expect(() => run("pg", ins(t("orders"), { values: [[param(0, 1)]] }))).toThrow(RowScopeError)
  })

  it("DEFAULT VALUES becomes a one-column insert (PG)", () => {
    const q = run("pg", ins(t("orders"), { defaultValues: true }))
    expect(q.sql).toBe('INSERT INTO "orders" ("tenant_id") VALUES ($1)')
    expect(q.params).toEqual([1])
  })

  it("DEFAULT VALUES becomes a one-column insert (MySQL)", () => {
    const q = run("mysql", ins(t("orders"), { defaultValues: true }))
    expect(q.sql).toBe("INSERT INTO `orders` (`tenant_id`) VALUES (?)")
    expect(q.params).toEqual([1])
  })

  it("DEFAULT VALUES becomes a one-column insert (MSSQL)", () => {
    const q = run("mssql", ins(t("orders"), { defaultValues: true }))
    expect(q.sql).toBe("INSERT INTO [orders] ([tenant_id]) VALUES (@p0)")
    expect(q.params).toEqual([1])
  })

  it("DEFAULT VALUES becomes a one-column insert (SQLite)", () => {
    const q = run("sqlite", ins(t("orders"), { defaultValues: true }))
    expect(q.sql).toBe('INSERT INTO "orders" ("tenant_id") VALUES (?)')
    expect(q.params).toEqual([1])
  })
})

describe("MERGE", () => {
  it("a listed source is filtered before matching, target predicate stays in ON", () => {
    const q = run(
      "pg",
      merge(t("orders"), t("lines"), [
        { type: "matched", action: "update", set: [{ column: "total", value: c("qty", "s") }] },
        { type: "not_matched", columns: ["total"], values: [c("qty", "s")] },
      ]),
    )
    expect(q.sql).toBe(
      'MERGE INTO "orders" USING (SELECT * FROM "lines" WHERE ("lines"."tenant_id" = $1)) AS "s" ON (("orders"."id" = "s"."id") AND ("orders"."tenant_id" = $2)) WHEN MATCHED THEN UPDATE SET "total" = "s"."qty" WHEN NOT MATCHED THEN INSERT ("total", "tenant_id") VALUES ("s"."qty", $3)',
    )
    expect(q.params).toEqual([1, 1, 1])
  })

  it("a listed source is filtered when the target is not listed", () => {
    const q = run(
      "pg",
      merge(t("plans"), t("lines"), [
        { type: "matched", action: "update", set: [{ column: "name", value: c("qty", "s") }] },
        { type: "not_matched", columns: ["name"], values: [c("qty", "s")] },
      ]),
    )
    expect(q.sql).toBe(
      'MERGE INTO "plans" USING (SELECT * FROM "lines" WHERE ("lines"."tenant_id" = $1)) AS "s" ON ("plans"."id" = "s"."id") WHEN MATCHED THEN UPDATE SET "name" = "s"."qty" WHEN NOT MATCHED THEN INSERT ("name") VALUES ("s"."qty")',
    )
    expect(q.params).toEqual([1])
  })

  it("an unlisted source is left alone", () => {
    const q = run("pg", merge(t("orders"), t("plans"), [{ type: "matched", action: "delete" }]))
    expect(q.sql).toBe(
      'MERGE INTO "orders" USING "plans" AS "s" ON (("orders"."id" = "s"."id") AND ("orders"."tenant_id" = $1)) WHEN MATCHED THEN DELETE',
    )
    expect(q.params).toEqual([1])
  })

  it("a subquery source is filtered through its own FROM", () => {
    const q = run(
      "pg",
      merge(t("plans"), sub(sel(t("orders"))), [{ type: "matched", action: "delete" }]),
    )
    expect(q.sql).toBe(
      'MERGE INTO "plans" USING (SELECT * FROM "orders" WHERE ("tenant_id" = $1)) AS "s" ON ("plans"."id" = "s"."id") WHEN MATCHED THEN DELETE',
    )
    expect(q.params).toEqual([1])
  })

  it("WHEN NOT MATCHED BY SOURCE is limited to the target tenant", () => {
    const q = run(
      "pg",
      merge(t("orders"), t("plans"), [
        { type: "not_matched_by_source", action: "delete" },
        {
          type: "not_matched_by_source",
          action: "update",
          condition: bin(">", c("total", "orders"), param(0, 3)),
          set: [{ column: "total", value: param(0, 0) }],
        },
      ]),
    )
    expect(q.sql).toBe(
      'MERGE INTO "orders" USING "plans" AS "s" ON (("orders"."id" = "s"."id") AND ("orders"."tenant_id" = $1)) WHEN NOT MATCHED BY SOURCE AND ("orders"."tenant_id" = $2) THEN DELETE WHEN NOT MATCHED BY SOURCE AND (("orders"."total" > $3) AND ("orders"."tenant_id" = $4)) THEN UPDATE SET "total" = $5',
    )
    expect(q.params).toEqual([1, 1, 3, 1, 0])
  })

  it("WHEN NOT MATCHED INSERT gets the tenant column", () => {
    const q = run(
      "pg",
      merge(t("orders"), t("plans"), [
        { type: "not_matched", columns: ["total"], values: [param(0, 4)] },
      ]),
    )
    expect(q.sql).toBe(
      'MERGE INTO "orders" USING "plans" AS "s" ON (("orders"."id" = "s"."id") AND ("orders"."tenant_id" = $1)) WHEN NOT MATCHED THEN INSERT ("total", "tenant_id") VALUES ($2, $3)',
    )
    expect(q.params).toEqual([1, 4, 1])
  })

  it("an aliased target is qualified by its alias", () => {
    const q = run(
      "pg",
      merge(t("orders", "o"), t("plans"), [{ type: "not_matched_by_source", action: "delete" }]),
    )
    expect(q.sql).toBe(
      'MERGE INTO "orders" AS "o" USING "plans" AS "s" ON (("orders"."id" = "s"."id") AND ("o"."tenant_id" = $1)) WHEN NOT MATCHED BY SOURCE AND ("o"."tenant_id" = $2) THEN DELETE',
    )
    expect(q.params).toEqual([1, 1])
  })
})

describe("double application", () => {
  const plugin = multiTenant({ tables: ["orders", "lines"], tenantId: () => 1 })
  const manager = new PluginManager([plugin])
  const printer = new PgPrinter()
  const shapes: Record<string, ASTNode> = {
    "RIGHT JOIN": sel(t("plans"), {
      joins: [join("RIGHT", t("orders"), eqCols(c("plan_id", "orders"), c("id", "plans")))],
    }),
    "unlisted FROM with a listed JOIN": sel(t("plans"), {
      joins: [join("INNER", t("orders"), eqCols(c("plan_id", "orders"), c("id", "plans")))],
    }),
    "UPDATE ... FROM": upd(t("orders"), {
      from: t("lines"),
      where: eqCols(c("order_id", "lines"), c("id", "orders")),
    }),
    "DELETE ... USING": del(t("orders"), {
      using: t("lines"),
      where: eqCols(c("order_id", "lines"), c("id", "orders")),
    }),
    "INSERT ... SELECT": ins(t("orders"), {
      columns: ["plan_id"],
      source: sel(t("plans"), { columns: [c("id")] }),
    }),
    "DEFAULT VALUES": ins(t("orders"), { defaultValues: true }),
    upsert: ins(t("orders"), {
      columns: ["id"],
      values: [[param(0, 1)]],
      onConflict: { columns: ["id"], action: { set: [{ column: "total", value: param(0, 9) }] } },
    }),
    "MERGE with a listed source": merge(t("plans"), t("lines"), [
      { type: "matched", action: "delete" },
    ]),
  }

  for (const [name, node] of Object.entries(shapes)) {
    it(`${name}: a second pass changes nothing`, () => {
      const once = manager.transformNode(node)
      const twice = manager.transformNode(once)
      expect(printer.print(twice)).toEqual(printer.print(once))
    })
  }

  it("a statement with no listed table comes back untouched", () => {
    const node = sel(t("plans"), {
      joins: [join("INNER", t("plans", "p2"), eqCols(c("id", "plans"), c("id", "p2")))],
    })
    expect(manager.transformNode(node)).toBe(node)
  })

  it("the flag is set only once every slot is handled", () => {
    const node = sel(t("plans"), {
      joins: [join("INNER", t("orders"), eqCols(c("plan_id", "orders"), c("id", "plans")))],
    })
    const out = manager.transformNode(node) as SelectNode
    expect((out.flags ?? 0) & QueryFlags.MultiTenantApplied).toBe(QueryFlags.MultiTenantApplied)
    expect(out.joins[0]!.on).not.toEqual(node.joins[0]!.on)
  })
})
