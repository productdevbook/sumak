import { AbilityBuilder, createMongoAbility } from "@casl/ability"
import type { PGlite } from "@electric-sql/pglite"
import { beforeEach, describe, expect, it } from "vitest"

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
  SubqueryNode,
  TableRefNode,
  UpdateNode,
} from "../../src/ast/nodes.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { CrossTenantJoinError, RowScopeError } from "../../src/errors.ts"
import { caslAuthz } from "../../src/plugin/casl.ts"
import { multiTenant, softDelete } from "../../src/plugin/factories.ts"
import { integer, serial, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import {
  createDeleteNode,
  createInsertNode,
  createMergeNode,
  createUpdateNode,
} from "../helpers/nodes.ts"
import { sharedPglite } from "./shared-pglite.ts"

// Two tenants share every table. Each shape below runs as tenant 1 and must
// neither read nor change a row of tenant 2.

let pg: PGlite

beforeEach(async () => {
  pg = await sharedPglite()
  await pg.exec(`
    CREATE TABLE plans (id int PRIMARY KEY, name text NOT NULL);
    CREATE TABLE orders (id int PRIMARY KEY, plan_id int, tenant_id int NOT NULL, total int NOT NULL);
    CREATE TABLE lines (id int PRIMARY KEY, order_id int, tenant_id int NOT NULL, qty int NOT NULL);
    CREATE TABLE notes (id serial PRIMARY KEY, tenant_id int NOT NULL, body text NOT NULL DEFAULT 'x');
    CREATE TABLE docs (id int PRIMARY KEY, "ownerId" int NOT NULL, title text NOT NULL);
    CREATE TABLE tags (id int PRIMARY KEY, doc_id int NOT NULL, label text NOT NULL);
    INSERT INTO plans VALUES (1, 'free'), (2, 'pro'), (3, 'only-b');
    INSERT INTO orders VALUES (1, 1, 1, 100), (2, 2, 1, 200), (3, 2, 2, 300), (4, 3, 2, 400), (5, 1, 1, 500);
    INSERT INTO lines VALUES (1, 1, 1, 5), (2, 1, 1, 6), (3, 3, 2, 7), (4, 4, 2, 8);
    INSERT INTO docs VALUES (1, 1, 'a'), (2, 1, 'b'), (3, 2, 'c'), (4, 2, 'd');
    INSERT INTO tags VALUES (1, 1, 'one'), (2, 3, 'two'), (3, 4, 'three');
  `)
})

const tables = {
  plans: { id: serial().primaryKey(), name: text() },
  orders: {
    id: serial().primaryKey(),
    plan_id: integer(),
    tenant_id: integer(),
    total: integer(),
    deleted_at: timestamp(),
  },
  lines: {
    id: serial().primaryKey(),
    order_id: integer(),
    tenant_id: integer(),
    qty: integer(),
    deleted_at: timestamp(),
  },
  notes: { id: serial().primaryKey(), tenant_id: integer(), body: text() },
  docs: { id: serial().primaryKey(), ownerId: integer(), title: text() },
  tags: { id: serial().primaryKey(), doc_id: integer(), label: text() },
}

const TENANT_A = 1

function tenantDb(strict = false) {
  return sumak({
    dialect: pgDialect(),
    plugins: [
      multiTenant({ tables: ["orders", "lines", "notes"], tenantId: () => TENANT_A, strict }),
    ],
    schema: defineSchema({ tables }),
  })
}

function caslDb() {
  const b = new AbilityBuilder(createMongoAbility)
  for (const action of ["read", "update", "delete"]) b.can(action, "Doc", { ownerId: 1 })
  return sumak({
    dialect: pgDialect(),
    plugins: [caslAuthz({ ability: b.build(), subjects: { docs: "Doc" } })],
    schema: defineSchema({ tables }),
  })
}

type Db = ReturnType<typeof tenantDb>

async function run(db: Db, node: ASTNode) {
  const q = db.compile(node)
  return (await pg.query<Record<string, unknown>>(q.sql, q.params as unknown[])).rows
}

async function rows(sql: string) {
  return (await pg.query<Record<string, unknown>>(sql)).rows
}

const t = (name: string, alias?: string): TableRefNode => ({ type: "table_ref", name, alias })
const c = (column: string, table?: string): ColumnRefNode => ({ type: "column_ref", column, table })
const as = (expr: ExpressionNode, alias: string): ExpressionNode => ({
  type: "aliased_expr",
  expr,
  alias,
})
const bin = (op: string, left: ExpressionNode, right: ExpressionNode): ExpressionNode => ({
  type: "binary_op",
  op,
  left,
  right,
})
const eqc = (a: ColumnRefNode, b: ColumnRefNode) => bin("=", a, b)
const sel = (
  from: SelectNode["from"],
  columns: ExpressionNode[],
  extra: Partial<SelectNode> = {},
) => ({ ...createSelectNode(), columns, from, ...extra }) satisfies SelectNode
const join = (
  joinType: JoinNode["joinType"],
  table: JoinNode["table"],
  on?: ExpressionNode,
  extra: Partial<JoinNode> = {},
): JoinNode => ({ type: "join", joinType, table, on, ...extra })
const sub = (query: SelectNode, alias?: string): SubqueryNode => ({
  type: "subquery",
  query,
  alias,
})
const upd = (table: TableRefNode, set: UpdateNode["set"], extra: Partial<UpdateNode> = {}) =>
  ({ ...createUpdateNode(table), set, allRows: true, ...extra }) satisfies UpdateNode
const del = (table: TableRefNode, extra: Partial<DeleteNode> = {}) =>
  ({ ...createDeleteNode(table), allRows: true, ...extra }) satisfies DeleteNode
const ins = (table: TableRefNode, extra: Partial<InsertNode> = {}) =>
  ({ ...createInsertNode(table), ...extra }) satisfies InsertNode
const merge = (
  target: TableRefNode,
  source: MergeNode["source"],
  on: ExpressionNode,
  whens: MergeNode["whens"],
) => ({ ...createMergeNode(target, source, "s", on), whens }) satisfies MergeNode

const ids = (r: Record<string, unknown>[], key: string) =>
  r.map((x) => x[key]).sort((a, b) => Number(a ?? -1) - Number(b ?? -1))

const tenantB = () =>
  Promise.all([
    rows("SELECT * FROM orders WHERE tenant_id = 2 ORDER BY id"),
    rows("SELECT * FROM lines WHERE tenant_id = 2 ORDER BY id"),
  ])

const PO = eqc(c("plan_id", "orders"), c("id", "plans"))
const OL = eqc(c("order_id", "lines"), c("id", "orders"))
const countOf = (e: ExpressionNode): ExpressionNode => ({
  type: "cast",
  dataType: "INTEGER",
  expr: { type: "function_call", name: "COUNT", args: [e] },
})

describe("multiTenant: tenant 2 is never read", () => {
  const db = tenantDb()
  const pids = [as(c("id", "plans"), "pid"), as(c("id", "orders"), "oid")]

  it("unlisted FROM, listed INNER JOIN", async () => {
    const r = await run(db, sel(t("plans"), pids, { joins: [join("INNER", t("orders"), PO)] }))
    expect(ids(r, "oid")).toEqual([1, 2, 5])
  })

  it("RIGHT JOIN of the listed table", async () => {
    const r = await run(db, sel(t("plans"), pids, { joins: [join("RIGHT", t("orders"), PO)] }))
    expect(ids(r, "oid")).toEqual([1, 2, 5])
  })

  it("listed FROM before a RIGHT JOIN keeps the preserved side whole", async () => {
    const r = await run(db, sel(t("orders"), pids, { joins: [join("RIGHT", t("plans"), PO)] }))
    expect(ids(r, "pid")).toEqual([1, 1, 2, 3])
    expect(ids(r, "oid")).toEqual([null, 1, 2, 5])
  })

  it("FULL JOIN of two listed tables", async () => {
    const r = await run(
      db,
      sel(t("orders"), [as(c("id", "orders"), "oid"), as(c("id", "lines"), "lid")], {
        joins: [join("FULL", t("lines"), OL)],
      }),
    )
    expect(ids(r, "oid")).toEqual([1, 1, 2, 5])
    expect(ids(r, "lid").filter((x) => x !== null)).toEqual([1, 2])
  })

  it("LEFT JOIN of two listed tables", async () => {
    const r = await run(
      db,
      sel(t("orders"), [as(c("id", "orders"), "oid"), as(c("id", "lines"), "lid")], {
        joins: [join("LEFT", t("lines"), OL)],
      }),
    )
    expect(ids(r, "oid")).toEqual([1, 1, 2, 5])
    expect(ids(r, "lid").filter((x) => x !== null)).toEqual([1, 2])
  })

  it("CROSS JOIN", async () => {
    const r = await run(db, sel(t("plans"), pids, { joins: [join("CROSS", t("orders"))] }))
    expect(r).toHaveLength(9)
    expect([...new Set(ids(r, "oid"))]).toEqual([1, 2, 5])
  })

  it("FROM a subquery joined to a listed table", async () => {
    const r = await run(
      db,
      sel(
        sub(sel(t("plans"), [c("id")], { limit: { type: "literal", value: 10 } }), "p"),
        [as(c("id", "p"), "pid"), as(c("id", "orders"), "oid")],
        { joins: [join("INNER", t("orders"), eqc(c("plan_id", "orders"), c("id", "p")))] },
      ),
    )
    expect(ids(r, "oid")).toEqual([1, 2, 5])
  })

  it("IN, EXISTS, scalar subquery, CTE, UNION and LATERAL", async () => {
    const inner = () => sel(t("orders"), [c("plan_id")])
    const inR = await run(
      db,
      sel(t("plans"), [c("id")], {
        where: { type: "in", negated: false, expr: c("id"), values: inner() },
      }),
    )
    expect(ids(inR, "id")).toEqual([1, 2])

    const exR = await run(
      db,
      sel(t("plans"), [c("id")], {
        where: {
          type: "exists",
          negated: false,
          query: sel(t("orders"), [{ type: "literal", value: 1 }], {
            where: eqc(c("plan_id", "orders"), c("id", "plans")),
          }),
        },
      }),
    )
    expect(ids(exR, "id")).toEqual([1, 2])

    const scalar = await run(
      db,
      sel(t("plans"), [
        as(c("id", "plans"), "pid"),
        as(
          sub(
            sel(t("orders"), [countOf({ type: "star" })], {
              where: eqc(c("plan_id", "orders"), c("id", "plans")),
            }),
          ),
          "n",
        ),
      ]),
    )
    expect(scalar.map((x) => [x.pid, x.n]).sort()).toEqual([
      [1, 2],
      [2, 1],
      [3, 0],
    ])

    const cte = await run(
      db,
      sel(t("x"), [c("id")], {
        ctes: [{ name: "x", recursive: false, query: sel(t("orders"), [c("id")]) }],
      }),
    )
    expect(ids(cte, "id")).toEqual([1, 2, 5])

    const union = await run(
      db,
      sel(t("orders"), [c("id")], {
        setOp: { op: "UNION", query: sel(t("orders"), [c("id")]) },
      }),
    )
    expect(ids(union, "id")).toEqual([1, 2, 5])

    const lateral = await run(
      db,
      sel(t("plans"), [as(c("id", "x"), "oid")], {
        joins: [
          join(
            "INNER",
            sub(sel(t("orders"), [c("id")], { where: PO }), "x"),
            { type: "literal", value: true },
            { lateral: true },
          ),
        ],
      }),
    )
    expect(ids(lateral, "oid")).toEqual([1, 2, 5])
  })

  it("strict mode refuses an unlisted table beside a listed one, whichever side", () => {
    const strict = tenantDb(true)
    const listedFirst = sel(t("orders"), [{ type: "star" }], {
      joins: [join("INNER", t("plans"), PO)],
    })
    const listedSecond = sel(t("plans"), [{ type: "star" }], {
      joins: [join("INNER", t("orders"), PO)],
    })
    expect(() => strict.compile(listedFirst)).toThrow(CrossTenantJoinError)
    expect(() => strict.compile(listedSecond)).toThrow(CrossTenantJoinError)
  })

  it("strict mode with crossTenant still filters the listed table", async () => {
    const r = await run(
      tenantDb(true),
      sel(t("plans"), pids, {
        flags: QueryFlags.CrossTenantOptOut,
        joins: [join("INNER", t("orders"), PO)],
      }),
    )
    expect(ids(r, "oid")).toEqual([1, 2, 5])
  })
})

describe("multiTenant: tenant 2 is never changed", () => {
  const db = tenantDb()

  it("UPDATE ... FROM a listed table", async () => {
    const before = await tenantB()
    await run(
      db,
      upd(t("orders"), [{ column: "total", value: param(0, 0) }], { from: t("lines"), where: OL }),
    )
    expect(await rows("SELECT id, total FROM orders ORDER BY id")).toEqual([
      { id: 1, total: 0 },
      { id: 2, total: 200 },
      { id: 3, total: 300 },
      { id: 4, total: 400 },
      { id: 5, total: 500 },
    ])
    expect(await tenantB()).toEqual(before)
  })

  it("UPDATE of an unlisted table FROM a listed one", async () => {
    await run(
      db,
      upd(t("plans"), [{ column: "name", value: param(0, "z") }], {
        from: t("orders"),
        where: eqc(c("plan_id", "orders"), c("id", "plans")),
      }),
    )
    expect(await rows("SELECT id, name FROM plans ORDER BY id")).toEqual([
      { id: 1, name: "z" },
      { id: 2, name: "z" },
      { id: 3, name: "only-b" },
    ])
  })

  it("UPDATE ... FROM a listed table joined to another listed table", async () => {
    await run(
      db,
      upd(t("plans"), [{ column: "name", value: param(0, "z") }], {
        from: t("orders"),
        joins: [join("INNER", t("lines"), OL)],
        where: eqc(c("plan_id", "orders"), c("id", "plans")),
      }),
    )
    expect(await rows("SELECT id, name FROM plans ORDER BY id")).toEqual([
      { id: 1, name: "z" },
      { id: 2, name: "pro" },
      { id: 3, name: "only-b" },
    ])
  })

  it("DELETE ... USING a listed table", async () => {
    const before = await tenantB()
    await run(db, del(t("orders"), { using: t("lines"), where: OL }))
    expect(ids(await rows("SELECT id FROM orders"), "id")).toEqual([2, 3, 4, 5])
    expect(await tenantB()).toEqual(before)
  })

  it("DELETE of an unlisted table USING a listed one", async () => {
    await run(
      db,
      del(t("plans"), { using: t("orders"), where: eqc(c("plan_id", "orders"), c("id", "plans")) }),
    )
    expect(ids(await rows("SELECT id FROM plans"), "id")).toEqual([3])
  })

  it("a plain UPDATE and DELETE", async () => {
    await run(db, upd(t("orders"), [{ column: "total", value: param(0, 0) }]))
    expect(await rows("SELECT id, total FROM orders WHERE tenant_id = 2 ORDER BY id")).toEqual([
      { id: 3, total: 300 },
      { id: 4, total: 400 },
    ])
    await run(db, del(t("lines")))
    expect(ids(await rows("SELECT id FROM lines"), "id")).toEqual([3, 4])
  })

  it("refuses to move a row to another tenant", () => {
    expect(() =>
      db.compile(upd(t("orders"), [{ column: "tenant_id", value: param(0, 2) }])),
    ).toThrow(RowScopeError)
  })

  it("INSERT with values", async () => {
    await run(
      db,
      ins(t("orders"), {
        columns: ["id", "total"],
        values: [[param(0, 10), param(0, 1)]],
      }),
    )
    expect(await rows("SELECT tenant_id FROM orders WHERE id = 10")).toEqual([{ tenant_id: 1 }])
  })

  it("INSERT naming the current tenant does not repeat the column", async () => {
    await run(
      db,
      ins(t("orders"), {
        columns: ["id", "total", "tenant_id"],
        values: [[param(0, 10), param(0, 1), param(0, 1)]],
      }),
    )
    expect(await rows("SELECT tenant_id FROM orders WHERE id = 10")).toEqual([{ tenant_id: 1 }])
  })

  it("INSERT ... SELECT stamps the tenant and reads only its own rows", async () => {
    await run(
      db,
      ins(t("orders"), {
        columns: ["id", "plan_id", "total"],
        source: sel(t("orders"), [bin("+", c("id"), param(0, 100)), c("plan_id"), c("total")]),
      }),
    )
    expect(await rows("SELECT id, tenant_id FROM orders WHERE id > 100 ORDER BY id")).toEqual([
      { id: 101, tenant_id: 1 },
      { id: 102, tenant_id: 1 },
      { id: 105, tenant_id: 1 },
    ])
  })

  it("INSERT ... SELECT from an unlisted table", async () => {
    await run(
      db,
      ins(t("orders"), {
        columns: ["id", "plan_id", "total"],
        source: sel(t("plans"), [bin("+", c("id"), param(0, 200)), c("id"), param(0, 0)]),
      }),
    )
    expect(await rows("SELECT id, tenant_id FROM orders WHERE id > 200 ORDER BY id")).toEqual([
      { id: 201, tenant_id: 1 },
      { id: 202, tenant_id: 1 },
      { id: 203, tenant_id: 1 },
    ])
  })

  it("INSERT ... SELECT over a set operation stamps every branch", async () => {
    await run(
      db,
      ins(t("orders"), {
        columns: ["id", "plan_id", "total"],
        source: sel(t("plans"), [bin("+", c("id"), param(0, 300)), c("id"), c("id")], {
          setOp: {
            op: "UNION ALL",
            query: sel(t("plans"), [bin("+", c("id"), param(0, 400)), c("id"), c("id")]),
          },
        }),
      }),
    )
    expect(await rows("SELECT id, tenant_id FROM orders WHERE id > 300 ORDER BY id")).toEqual([
      { id: 301, tenant_id: 1 },
      { id: 302, tenant_id: 1 },
      { id: 303, tenant_id: 1 },
      { id: 401, tenant_id: 1 },
      { id: 402, tenant_id: 1 },
      { id: 403, tenant_id: 1 },
    ])
  })

  it("INSERT ... DEFAULT VALUES becomes a one-column insert of the tenant", async () => {
    await run(db, ins(t("notes"), { defaultValues: true }))
    expect(await rows("SELECT tenant_id, body FROM notes")).toEqual([{ tenant_id: 1, body: "x" }])
  })

  it("ON CONFLICT DO UPDATE cannot reach another tenant's row", async () => {
    const before = await tenantB()
    await run(
      db,
      ins(t("orders"), {
        columns: ["id", "total"],
        values: [[param(0, 3), param(0, 999)]],
        onConflict: {
          columns: ["id"],
          action: { set: [{ column: "total", value: c("total", "excluded") }] },
        },
      }),
    )
    await run(
      db,
      ins(t("orders"), {
        columns: ["id", "total"],
        values: [[param(0, 1), param(0, 999)]],
        onConflict: {
          columns: ["id"],
          action: { set: [{ column: "total", value: c("total", "excluded") }] },
        },
      }),
    )
    expect(await tenantB()).toEqual(before)
    expect(await rows("SELECT total FROM orders WHERE id = 1")).toEqual([{ total: 999 }])
  })

  it("refuses an insert for another tenant", () => {
    expect(() =>
      db.compile(
        ins(t("orders"), { columns: ["id", "tenant_id"], values: [[param(0, 10), param(0, 2)]] }),
      ),
    ).toThrow(RowScopeError)
  })

  it("MERGE with a listed source and target: the source is filtered before matching", async () => {
    const before = await tenantB()
    await run(
      db,
      merge(t("orders"), t("lines"), eqc(c("id", "orders"), c("id", "s")), [
        {
          type: "matched",
          action: "update",
          set: [{ column: "total", value: c("qty", "s") }],
        },
        { type: "not_matched_by_source", action: "delete" },
      ]),
    )
    expect(await rows("SELECT id, total FROM orders WHERE tenant_id = 1 ORDER BY id")).toEqual([
      { id: 1, total: 5 },
      { id: 2, total: 6 },
    ])
    expect(await tenantB()).toEqual(before)
  })

  it("MERGE WHEN NOT MATCHED inserts for the current tenant only", async () => {
    const before = await tenantB()
    await run(
      db,
      merge(t("orders"), t("plans"), eqc(c("id", "orders"), c("id", "s")), [
        {
          type: "matched",
          action: "update",
          set: [{ column: "total", value: bin("+", c("total", "orders"), param(0, 1)) }],
        },
        {
          type: "not_matched",
          columns: ["id", "plan_id", "total"],
          values: [bin("+", c("id", "s"), param(0, 100)), c("id", "s"), param(0, 0)],
        },
      ]),
    )
    expect(
      await rows("SELECT id, total, tenant_id FROM orders WHERE tenant_id = 1 ORDER BY id"),
    ).toEqual([
      { id: 1, total: 101, tenant_id: 1 },
      { id: 2, total: 201, tenant_id: 1 },
      { id: 5, total: 500, tenant_id: 1 },
      { id: 103, total: 0, tenant_id: 1 },
    ])
    expect(await tenantB()).toEqual(before)
  })

  it("MERGE into an unlisted target still filters a listed source", async () => {
    await run(
      db,
      merge(t("plans"), t("lines"), eqc(c("id", "plans"), c("id", "s")), [
        { type: "matched", action: "update", set: [{ column: "name", value: param(0, "m") }] },
        {
          type: "not_matched",
          columns: ["id", "name"],
          values: [bin("+", c("id", "s"), param(0, 100)), param(0, "n")],
        },
      ]),
    )
    expect(await rows("SELECT id, name FROM plans ORDER BY id")).toEqual([
      { id: 1, name: "m" },
      { id: 2, name: "m" },
      { id: 3, name: "only-b" },
    ])
  })
})

describe("caslAuthz: rows the ability does not cover are never read or changed", () => {
  const db = caslDb()
  const docRows = () => rows('SELECT id, "ownerId", title FROM docs ORDER BY id')

  it("INNER, RIGHT and FULL joins of a listed table", async () => {
    const tid = as(c("id", "tags"), "tid")
    const did = as(c("id", "docs"), "did")
    const on = eqc(c("doc_id", "tags"), c("id", "docs"))
    const inner = await run(
      db,
      sel(t("tags"), [tid, did], { joins: [join("INNER", t("docs"), on)] }),
    )
    expect(inner.map((r) => [r.tid, r.did])).toEqual([[1, 1]])

    const right = await run(
      db,
      sel(t("tags"), [tid, did], { joins: [join("RIGHT", t("docs"), on)] }),
    )
    expect(ids(right, "did")).toEqual([1, 2])

    const left = await run(
      db,
      sel(t("docs"), [tid, did], { joins: [join("RIGHT", t("tags"), on)] }),
    )
    expect(ids(left, "tid")).toEqual([1, 2, 3])
    expect(ids(left, "did")).toEqual([null, null, 1])

    const full = await run(db, sel(t("tags"), [tid, did], { joins: [join("FULL", t("docs"), on)] }))
    expect(ids(full, "did").filter((x) => x !== null)).toEqual([1, 2])
  })

  it("nested selects", async () => {
    const r = await run(
      db,
      sel(t("tags"), [c("id")], {
        where: {
          type: "in",
          negated: false,
          expr: c("doc_id"),
          values: sel(t("docs"), [c("id")]),
        },
      }),
    )
    expect(ids(r, "id")).toEqual([1])
  })

  it("UPDATE ... FROM and DELETE ... USING", async () => {
    await run(
      db,
      upd(t("docs"), [{ column: "title", value: param(0, "x") }], {
        from: t("tags"),
        where: eqc(c("doc_id", "tags"), c("id", "docs")),
      }),
    )
    expect((await docRows()).map((r) => r.title)).toEqual(["x", "b", "c", "d"])
    await run(
      db,
      del(t("docs"), { using: t("tags"), where: eqc(c("doc_id", "tags"), c("id", "docs")) }),
    )
    expect(ids(await rows("SELECT id FROM docs"), "id")).toEqual([2, 3, 4])
  })

  it("ON CONFLICT DO UPDATE only touches rows the ability may update", async () => {
    const upsert = (id: number) =>
      ins(t("docs"), {
        columns: ["id", "ownerId", "title"],
        values: [[param(0, id), param(0, 1), param(0, "mine")]],
        onConflict: {
          columns: ["id"],
          action: { set: [{ column: "title", value: c("title", "excluded") }] },
        },
      })
    await run(db, upsert(3))
    await run(db, upsert(1))
    expect((await docRows()).map((r) => r.title)).toEqual(["mine", "b", "c", "d"])
  })

  it("MERGE: matched update and delete respect their actions, the source respects read", async () => {
    await run(
      db,
      merge(t("docs"), t("tags"), eqc(c("id", "docs"), c("doc_id", "s")), [
        { type: "matched", action: "update", set: [{ column: "title", value: param(0, "m") }] },
      ]),
    )
    expect((await docRows()).map((r) => r.title)).toEqual(["m", "b", "c", "d"])

    await run(
      db,
      merge(t("tags"), t("docs"), eqc(c("doc_id", "tags"), c("id", "s")), [
        { type: "matched", action: "update", set: [{ column: "label", value: param(0, "seen") }] },
      ]),
    )
    expect(await rows("SELECT id, label FROM tags ORDER BY id")).toEqual([
      { id: 1, label: "seen" },
      { id: 2, label: "two" },
      { id: 3, label: "three" },
    ])

    await run(
      db,
      merge(t("docs"), t("tags"), eqc(c("id", "docs"), c("doc_id", "s")), [
        { type: "matched", action: "delete" },
      ]),
    )
    expect(ids(await rows("SELECT id FROM docs"), "id")).toEqual([2, 3, 4])
  })
})

describe("softDelete: a deleted row is never read through a join", () => {
  // Orders 1 and 3 are deleted, and so is line 2.
  beforeEach(async () => {
    await pg.exec(`
      ALTER TABLE orders ADD COLUMN deleted_at timestamp;
      ALTER TABLE lines ADD COLUMN deleted_at timestamp;
      UPDATE orders SET deleted_at = now() WHERE id IN (1, 3);
      UPDATE lines SET deleted_at = now() WHERE id = 2;
    `)
  })
  const db = sumak({
    dialect: pgDialect(),
    plugins: [softDelete({ tables: ["orders", "lines"] })],
    schema: defineSchema({ tables }),
  })
  const pids = [as(c("id", "plans"), "pid"), as(c("id", "orders"), "oid")]
  const pairs = (r: Record<string, unknown>[]) =>
    r
      .map((x) => [x.pid, x.oid])
      .sort((a, b) => Number(a[0]) - Number(b[0]) || Number(a[1] ?? 0) - Number(b[1] ?? 0))

  it("INNER and RIGHT JOIN of the listed table", async () => {
    for (const type of ["INNER", "RIGHT"] as const) {
      const r = await run(db, sel(t("plans"), pids, { joins: [join(type, t("orders"), PO)] }))
      expect(ids(r, "oid")).toEqual([2, 4, 5])
    }
  })

  it("LEFT JOIN reads a deleted row as NULLs", async () => {
    await rows("UPDATE orders SET deleted_at = now() WHERE id = 5")
    const r = await run(db, sel(t("plans"), pids, { joins: [join("LEFT", t("orders"), PO)] }))
    expect(pairs(r)).toEqual([
      [1, null],
      [2, 2],
      [3, 4],
    ])
  })

  it("a listed FROM before a RIGHT JOIN keeps the preserved side whole", async () => {
    await rows("UPDATE orders SET deleted_at = now() WHERE id = 5")
    const r = await run(db, sel(t("orders"), pids, { joins: [join("RIGHT", t("plans"), PO)] }))
    expect(pairs(r)).toEqual([
      [1, null],
      [2, 2],
      [3, 4],
    ])
  })

  it("FULL and CROSS JOIN", async () => {
    const full = await run(db, sel(t("plans"), pids, { joins: [join("FULL", t("orders"), PO)] }))
    expect(ids(full, "oid")).toEqual([2, 4, 5])
    const cross = await run(db, sel(t("plans"), pids, { joins: [join("CROSS", t("orders"))] }))
    expect([...new Set(ids(cross, "oid"))]).toEqual([2, 4, 5])
  })

  it("includeDeleted reads every row", async () => {
    const r = await run(
      db,
      sel(t("plans"), pids, { joins: [join("RIGHT", t("orders"), PO)], softDeleteMode: "include" }),
    )
    expect(ids(r, "oid")).toEqual([1, 2, 3, 4, 5])
  })

  it("UPDATE ... FROM and DELETE ... USING", async () => {
    await run(
      db,
      upd(t("plans"), [{ column: "name", value: param(0, "z") }], {
        from: t("orders"),
        where: bin("AND", PO, bin("<", c("id", "orders"), param(0, 4))),
      }),
    )
    expect(await rows("SELECT id FROM plans WHERE name = 'z'")).toEqual([{ id: 2 }])
    await run(
      db,
      del(t("plans"), { using: t("lines"), where: eqc(c("id", "lines"), c("id", "plans")) }),
    )
    expect(ids(await rows("SELECT id FROM plans"), "id")).toEqual([2])
  })

  it("MERGE neither matches, reads nor sweeps a deleted row", async () => {
    await run(
      db,
      merge(t("orders"), t("lines"), eqc(c("id", "orders"), c("id", "s")), [
        { type: "matched", action: "update", set: [{ column: "total", value: c("qty", "s") }] },
        { type: "not_matched_by_source", action: "delete" },
      ]),
    )
    // Line 2 is deleted, so order 2 has no source row; deleted orders 1 and 3 stay as they were.
    expect(await rows("SELECT id, total FROM orders ORDER BY id")).toEqual([
      { id: 1, total: 100 },
      { id: 3, total: 300 },
      { id: 4, total: 8 },
    ])
  })
})
