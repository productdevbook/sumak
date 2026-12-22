import { AbilityBuilder, createMongoAbility } from "@casl/ability"
import { describe, expect, it } from "vitest"

import { param } from "../../src/ast/expression.ts"
import { createSelectNode } from "../../src/ast/nodes.ts"
import type {
  ASTNode,
  CallRules,
  ColumnRefNode,
  DeleteNode,
  ExpressionNode,
  InsertNode,
  JoinNode,
  MergeNode,
  SelectNode,
  SubqueryNode,
  TableFunctionNode,
  TableRefNode,
  UpdateNode,
} from "../../src/ast/nodes.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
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

// Every slot of every statement node is classified here. Adding a field to a
// statement node fails the type check until the field is classified, and a
// field classified "table" or "nested" must come with a case below that puts a
// listed table in it and proves the plugins filter it.

type Kind = "table" | "nested" | "none"

type TableHolding<N> = {
  [K in keyof N]-?: Extract<NonNullable<N[K]>, TableRefNode | JoinNode[]> extends never ? never : K
}[keyof N]

const tableSlots = {
  select: { from: true, joins: true } satisfies Record<TableHolding<SelectNode>, true>,
  insert: { table: true } satisfies Record<TableHolding<InsertNode>, true>,
  update: { table: true, from: true, joins: true } satisfies Record<TableHolding<UpdateNode>, true>,
  delete: {
    table: true,
    using: true,
    joins: true,
  } satisfies Record<TableHolding<DeleteNode>, true>,
  merge: { target: true, source: true } satisfies Record<TableHolding<MergeNode>, true>,
}

const kinds = {
  select: {
    type: "none",
    distinct: "none",
    distinctOn: "nested",
    columns: "nested",
    from: "table",
    joins: "table",
    where: "nested",
    groupBy: "nested",
    having: "nested",
    orderBy: "nested",
    limit: "nested",
    withTies: "none",
    offset: "nested",
    ctes: "nested",
    setOp: "nested",
    lock: "none",
    windows: "nested",
    flags: "none",
    softDeleteMode: "none",
    crossTenantReason: "none",
    label: "none",
    options: "none",
    guard: "none",
  } satisfies Record<keyof SelectNode, Kind>,
  insert: {
    type: "none",
    insertMode: "none",
    table: "table",
    columns: "none",
    values: "nested",
    returning: "nested",
    onConflict: "nested",
    onDuplicateKeyUpdate: "nested",
    ctes: "nested",
    source: "nested",
    defaultValues: "none",
    overriding: "none",
    flags: "none",
    label: "none",
    unnest: "none",
  } satisfies Record<keyof InsertNode, Kind>,
  update: {
    type: "none",
    table: "table",
    set: "nested",
    where: "nested",
    returning: "nested",
    from: "table",
    joins: "table",
    ctes: "nested",
    orderBy: "nested",
    limit: "nested",
    flags: "none",
    softDeleteMode: "none",
    allRows: "none",
    label: "none",
    primaryKey: "none",
  } satisfies Record<keyof UpdateNode, Kind>,
  delete: {
    type: "none",
    table: "table",
    where: "nested",
    returning: "nested",
    ctes: "nested",
    using: "table",
    joins: "table",
    orderBy: "nested",
    limit: "nested",
    flags: "none",
    allRows: "none",
    label: "none",
    primaryKey: "none",
  } satisfies Record<keyof DeleteNode, Kind>,
  merge: {
    type: "none",
    target: "table",
    source: "table",
    sourceAlias: "none",
    on: "nested",
    whens: "nested",
    returning: "nested",
    ctes: "nested",
    flags: "none",
    label: "none",
  } satisfies Record<keyof MergeNode, Kind>,
}

const OWNER = 1
const TENANT = 9

const tables = {
  plans: { id: serial().primaryKey(), name: text() },
  orders: {
    id: serial().primaryKey(),
    authorId: integer(),
    tenant_id: integer().defaultTo(0),
    total: integer(),
    deleted_at: timestamp(),
  },
}

const ability = (() => {
  const b = new AbilityBuilder(createMongoAbility)
  for (const action of ["read", "update", "delete"]) b.can(action, "Order", { authorId: OWNER })
  return b.build()
})()

const dialects = {
  pg: () => pgDialect({ version: 17 as number }),
  mysql: () => mysqlDialect(),
  mssql: () => mssqlDialect({ version: 2022 }),
}
const mtDb = (d: keyof typeof dialects = "pg") =>
  sumak({
    dialect: dialects[d](),
    plugins: [multiTenant({ tables: ["orders"], tenantId: () => TENANT })],
    schema: defineSchema({ tables: tables }),
  })
const caslDb = (d: "pg" | "mysql" = "pg") =>
  sumak({
    dialect: dialects[d](),
    plugins: [caslAuthz({ ability, subjects: { orders: "Order" } })],
    schema: defineSchema({ tables: tables }),
  })

const sdDb = (d: keyof typeof dialects = "pg") =>
  sumak({
    dialect: dialects[d](),
    plugins: [softDelete({ tables: ["orders"] })],
    schema: defineSchema({ tables: tables }),
  })

const t = (name: string): TableRefNode => ({ type: "table_ref", name })
const c = (column: string, table?: string): ColumnRefNode => ({ type: "column_ref", column, table })
const lit = (value: number): ExpressionNode => ({ type: "literal", value })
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
const inner = (): SelectNode => sel(t("orders"), { columns: [c("id")] })
const sub = (alias?: string): SubqueryNode => ({ type: "subquery", query: inner(), alias })
const elements = (json: ExpressionNode): TableFunctionNode => ({
  type: "table_function",
  fn: "json_elements",
  args: [json],
  alias: "e",
  columns: ["value"],
  element: "integer",
})
const innerJoin = (table: JoinNode["table"], on: ExpressionNode = lit(1)): JoinNode => ({
  type: "join",
  joinType: "INNER",
  table,
  on,
})
const exists = (): ExpressionNode => ({ type: "exists", query: inner(), negated: false })
const upd = (extra: Partial<UpdateNode> = {}): UpdateNode => ({
  ...createUpdateNode(t("plans")),
  set: [{ column: "name", value: param(0, "x") }],
  allRows: true,
  ...extra,
})
const del = (extra: Partial<DeleteNode> = {}): DeleteNode => ({
  ...createDeleteNode(t("plans")),
  allRows: true,
  ...extra,
})
const ins = (extra: Partial<InsertNode> = {}): InsertNode => ({
  ...createInsertNode(t("plans")),
  columns: ["name"],
  values: [[param(0, "x")]],
  ...extra,
})
const merge = (
  target: TableRefNode,
  source: MergeNode["source"],
  whens: MergeNode["whens"],
  extra: Partial<MergeNode> = {},
): MergeNode => ({
  ...createMergeNode(target, source, "s", lit(1)),
  whens,
  ...extra,
})
const matchedDelete: MergeNode["whens"] = [{ type: "matched", action: "delete" }]
const returning = (e: ExpressionNode): ExpressionNode[] => [e]

interface SlotCase {
  node: () => ASTNode
  /** Dialects differ in what they print; the default is PG. */
  dialect?: "mysql"
  /** The CASL plugin does not rewrite this slot by design (plain INSERT). */
  casl?: false
  /** Soft delete filters reads and updates: an INSERT target and a hard DELETE's stay as they are. */
  soft?: false
  /** Overrides the assertion for slots filtered by writing a column rather than a predicate. */
  mtSql?: RegExp
}

const slotCases: Record<string, SlotCase[]> = {
  "select.distinctOn": [{ node: () => sel(t("plans"), { distinctOn: [sub()] }) }],
  "select.columns": [{ node: () => sel(t("plans"), { columns: [sub("x")] }) }],
  "select.from": [
    { node: () => sel(t("orders")) },
    { node: () => sel(t("orders"), { joins: [{ ...innerJoin(t("plans")), joinType: "RIGHT" }] }) },
    { node: () => sel({ ...sub("x") }) },
    { node: () => sel(elements(sub())) },
  ],
  "select.joins": [
    { node: () => sel(t("plans"), { joins: [innerJoin(t("orders"))] }) },
    { node: () => sel(t("plans"), { joins: [{ ...innerJoin(t("orders")), joinType: "RIGHT" }] }) },
    { node: () => sel(t("plans"), { joins: [{ ...innerJoin(t("orders")), joinType: "FULL" }] }) },
    { node: () => sel(t("plans"), { joins: [{ ...innerJoin(t("orders")), joinType: "LEFT" }] }) },
    {
      node: () =>
        sel(t("plans"), { joins: [{ type: "join", joinType: "CROSS", table: t("orders") }] }),
    },
    { node: () => sel(t("plans"), { joins: [innerJoin(sub("x"))] }) },
    {
      node: () => sel(t("plans"), { joins: [{ ...innerJoin(sub("x")), lateral: true }] }),
    },
    { node: () => sel(t("plans"), { joins: [{ ...innerJoin(elements(sub())), lateral: true }] }) },
  ],
  "select.where": [{ node: () => sel(t("plans"), { where: exists() }) }],
  "select.groupBy": [{ node: () => sel(t("plans"), { groupBy: [sub()] }) }],
  "select.having": [{ node: () => sel(t("plans"), { having: exists() }) }],
  "select.orderBy": [
    { node: () => sel(t("plans"), { orderBy: [{ expr: sub(), direction: "ASC" }] }) },
  ],
  "select.limit": [{ node: () => sel(t("plans"), { limit: sub() }) }],
  "select.offset": [{ node: () => sel(t("plans"), { offset: sub() }) }],
  "select.ctes": [
    {
      node: () => sel(t("plans"), { ctes: [{ name: "x", recursive: false, query: inner() }] }),
    },
  ],
  "select.setOp": [{ node: () => sel(t("plans"), { setOp: { op: "UNION", query: inner() } }) }],
  "select.windows": [
    {
      node: () => sel(t("plans"), { windows: [{ name: "w", partitionBy: [sub()], orderBy: [] }] }),
    },
  ],
  "insert.table": [
    {
      node: () => ins({ table: t("orders"), columns: ["total"], values: [[param(0, 5)]] }),
      casl: false,
      soft: false,
      mtSql: /\("total", "tenant_id"\)/,
    },
  ],
  "insert.values": [{ node: () => ins({ values: [[sub()]] }) }],
  "insert.returning": [{ node: () => ins({ returning: returning(sub()) }) }],
  "insert.onConflict": [
    {
      node: () =>
        ins({
          onConflict: { columns: ["id"], action: { set: [{ column: "name", value: sub() }] } },
        }),
    },
    {
      node: () =>
        ins({
          onConflict: {
            columns: ["id"],
            action: { set: [{ column: "name", value: param(0, "y") }] },
            where: exists(),
          },
        }),
    },
  ],
  "insert.onDuplicateKeyUpdate": [
    {
      node: () => ins({ onDuplicateKeyUpdate: [{ column: "name", value: sub() }] }),
      dialect: "mysql",
    },
  ],
  "insert.ctes": [{ node: () => ins({ ctes: [{ name: "x", recursive: false, query: inner() }] }) }],
  "insert.source": [
    {
      node: () =>
        ins({
          columns: ["id"],
          values: [],
          source: sel(t("orders"), { columns: [c("id")] }),
        }),
    },
  ],
  "update.table": [{ node: () => upd({ table: t("orders") }) }],
  "update.set": [{ node: () => upd({ set: [{ column: "name", value: sub() }] }) }],
  "update.where": [{ node: () => upd({ where: exists() }) }],
  "update.returning": [{ node: () => upd({ returning: returning(sub()) }) }],
  "update.from": [{ node: () => upd({ from: t("orders") }) }],
  "update.joins": [
    { node: () => upd({ joins: [innerJoin(t("orders"))] }) },
    { node: () => upd({ joins: [{ ...innerJoin(t("orders")), joinType: "RIGHT" }] }) },
    { node: () => upd({ joins: [innerJoin(sub("x"))] }) },
  ],
  "update.ctes": [{ node: () => upd({ ctes: [{ name: "x", recursive: false, query: inner() }] }) }],
  "update.orderBy": [
    { node: () => upd({ orderBy: [{ expr: sub(), direction: "ASC" }] }), dialect: "mysql" },
  ],
  "update.limit": [{ node: () => upd({ limit: sub() }), dialect: "mysql" }],
  "delete.table": [{ node: () => del({ table: t("orders") }), soft: false }],
  "delete.where": [{ node: () => del({ where: exists() }) }],
  "delete.returning": [{ node: () => del({ returning: returning(sub()) }) }],
  "delete.ctes": [{ node: () => del({ ctes: [{ name: "x", recursive: false, query: inner() }] }) }],
  "delete.using": [{ node: () => del({ using: t("orders") }) }],
  "delete.joins": [
    { node: () => del({ joins: [innerJoin(t("orders"))] }), dialect: "mysql" },
    {
      node: () => del({ joins: [{ ...innerJoin(t("orders")), joinType: "RIGHT" }] }),
      dialect: "mysql",
    },
    { node: () => del({ joins: [innerJoin(sub("x"))] }), dialect: "mysql" },
  ],
  "delete.orderBy": [
    { node: () => del({ orderBy: [{ expr: sub(), direction: "ASC" }] }), dialect: "mysql" },
  ],
  "delete.limit": [{ node: () => del({ limit: sub() }), dialect: "mysql" }],
  "merge.target": [
    { node: () => merge(t("orders"), t("plans"), [{ type: "matched", action: "delete" }]) },
  ],
  "merge.source": [
    { node: () => merge(t("plans"), t("orders"), matchedDelete) },
    { node: () => merge(t("orders"), t("orders"), matchedDelete) },
    { node: () => merge(t("plans"), sub(), matchedDelete) },
  ],
  "merge.on": [{ node: () => merge(t("plans"), t("plans"), matchedDelete, { on: exists() }) }],
  "merge.whens": [
    {
      node: () =>
        merge(t("plans"), t("plans"), [
          { type: "matched", action: "update", condition: exists(), set: [] },
        ]),
    },
    {
      node: () =>
        merge(t("plans"), t("plans"), [
          { type: "matched", action: "update", set: [{ column: "name", value: sub() }] },
        ]),
    },
    {
      node: () =>
        merge(t("plans"), t("plans"), [
          { type: "not_matched", condition: exists(), columns: ["name"], values: [param(0, "x")] },
        ]),
    },
    {
      node: () =>
        merge(t("plans"), t("plans"), [
          { type: "not_matched", columns: ["name"], values: [sub()] },
        ]),
    },
    {
      node: () =>
        merge(t("plans"), t("plans"), [
          { type: "not_matched_by_source", action: "delete", condition: exists() },
        ]),
    },
    {
      node: () =>
        merge(t("plans"), t("plans"), [
          {
            type: "not_matched_by_source",
            action: "update",
            set: [{ column: "name", value: sub() }],
          },
        ]),
    },
  ],
  "merge.returning": [
    { node: () => merge(t("plans"), t("plans"), matchedDelete, { returning: returning(sub()) }) },
  ],
  "merge.ctes": [
    {
      node: () =>
        merge(t("plans"), t("plans"), matchedDelete, {
          ctes: [{ name: "x", recursive: false, query: inner() }],
        }),
    },
  ],
}

const listedTable = (n: ASTNode): boolean => JSON.stringify(n).includes('"name":"orders"')

describe("every statement slot is classified and covered", () => {
  for (const [statement, slots] of Object.entries(kinds)) {
    it(`${statement}: the slots classified as table match the slots that hold a table`, () => {
      const classified = Object.entries(slots)
        .filter(([, kind]) => kind === "table")
        .map(([slot]) => slot)
        .sort()
      expect(classified).toEqual(
        Object.keys(tableSlots[statement as keyof typeof tableSlots]).sort(),
      )
    })

    it(`${statement}: every table or nested slot has a case`, () => {
      for (const [slot, kind] of Object.entries(slots)) {
        if (kind === "none") continue
        expect(slotCases[`${statement}.${slot}`], `${statement}.${slot}`).toBeDefined()
      }
    })
  }

  it("the cases name only classified slots", () => {
    for (const key of Object.keys(slotCases)) {
      const [statement, slot] = key.split(".") as [keyof typeof kinds, string]
      const kind = (kinds[statement] as Record<string, Kind>)[slot]
      expect(kind, key).toBeDefined()
      expect(kind, key).not.toBe("none")
    }
  })
})

describe("multiTenant filters a listed table in every slot", () => {
  for (const [key, cases] of Object.entries(slotCases)) {
    cases.forEach((slotCase, i) => {
      it(`${key} #${i + 1}`, () => {
        const node = slotCase.node()
        expect(listedTable(node)).toBe(true)
        const q = mtDb(slotCase.dialect).compile(node)
        expect(q.params).toContain(TENANT)
        expect(q.sql).toMatch(slotCase.mtSql ?? /.tenant_id. = [$?]\d*/)
      })
    })
  }
})

describe("caslAuthz filters a listed table in every slot", () => {
  for (const [key, cases] of Object.entries(slotCases)) {
    cases.forEach((slotCase, i) => {
      it(`${key} #${i + 1}`, () => {
        const q = caslDb(slotCase.dialect).compile(slotCase.node())
        if (slotCase.casl === false) {
          expect(q.params).not.toContain(OWNER)
          return
        }
        expect(q.params).toContain(OWNER)
        expect(q.sql).toMatch(/authorId. = [$?]\d*/)
      })
    })
  }
})

describe("softDelete filters a listed table in every slot", () => {
  for (const [key, cases] of Object.entries(slotCases)) {
    cases.forEach((slotCase, i) => {
      it(`${key} #${i + 1}`, () => {
        const q = sdDb(slotCase.dialect).compile(slotCase.node())
        if (slotCase.soft === false) expect(q.sql).not.toContain("deleted_at")
        else expect(q.sql).toMatch(/.deleted_at. IS NULL/)
      })
    })
  }
})

const OPERATOR: CallRules = { feature: "TRIGRAM_SEARCH", operator: "%", result: "argument" }

const leaf = "leaf"
type ExprCase = (s: SubqueryNode) => ExpressionNode
const fnCall = (extra: object, args: ExpressionNode[] = []): ExpressionNode => ({
  type: "function_call",
  name: "f",
  args,
  ...extra,
})
const orderBy = (expr: ExpressionNode) => [{ expr, direction: "ASC" as const }]

const exprCases: Record<ExpressionNode["type"], ExprCase[] | typeof leaf> = {
  column_ref: leaf,
  literal: leaf,
  param: leaf,
  raw: leaf,
  star: leaf,
  binary_op: [(s) => bin("=", c("id"), s), (s) => bin("=", s, c("id"))],
  unary_op: [(s) => ({ type: "unary_op", op: "NOT", operand: s, position: "prefix" })],
  function_call: [
    (s) => fnCall({}, [s]),
    (s) => fnCall({ filter: s }),
    (s) => fnCall({ orderBy: orderBy(s) }),
    (s) => fnCall({ withinGroup: orderBy(s) }),
    (s) => fnCall({ helper: "jsonContains" }, [c("id"), s]),
    (s) => fnCall({ helper: "jsonSet" }, [c("id"), lit(1), s, lit(1)]),
    (s) => fnCall({ helper: "concatWs" }, [lit(1), s, c("id")]),
    (s) => fnCall({ helper: "dateDiffMonth" }, [s, c("id")]),
    (s) => fnCall({ helper: "l2Distance" }, [c("id"), s]),
    (s) => fnCall({ rules: OPERATOR }, [c("id"), s]),
    (s) => fnCall({ rules: OPERATOR }, [s, c("id")]),
    (s) =>
      fnCall({ helper: "textRank" }, [{ type: "full_text_search", columns: [c("id")], query: s }]),
    (s) =>
      fnCall({ helper: "tsHeadline" }, [
        s,
        { type: "full_text_search", columns: [c("id")], query: lit(1) },
        lit(1),
      ]),
  ],
  subquery: [(s) => s],
  between: [
    (s) => ({ type: "between", expr: s, low: lit(1), high: lit(2), negated: false }),
    (s) => ({ type: "between", expr: c("id"), low: s, high: lit(2), negated: false }),
    (s) => ({ type: "between", expr: c("id"), low: lit(1), high: s, negated: false }),
  ],
  in: [
    (s) => ({ type: "in", expr: s, values: [lit(1)], negated: false }),
    (s) => ({ type: "in", expr: c("id"), values: [s], negated: false }),
    (s) => ({ type: "in", expr: c("id"), values: s.query, negated: false }),
  ],
  is_null: [(s) => ({ type: "is_null", expr: s, negated: false })],
  is_json: [(s) => ({ type: "is_json", expr: s, negated: false })],
  case: [
    (s) => ({ type: "case", operand: s, whens: [], else_: lit(1) }),
    (s) => ({ type: "case", whens: [{ condition: s, result: lit(1) }] }),
    (s) => ({ type: "case", whens: [{ condition: lit(1), result: s }] }),
    (s) => ({ type: "case", whens: [], else_: s }),
  ],
  cast: [(s) => ({ type: "cast", expr: s, dataType: "TEXT" })],
  collate: [(s) => ({ type: "collate", expr: s, collation: "C" })],
  exists: [(s) => ({ type: "exists", query: s.query, negated: false })],
  json_access: [(s) => ({ type: "json_access", expr: s, path: "a", operator: "->" })],
  array_expr: [(s) => ({ type: "array_expr", elements: [s] })],
  window_function: [
    (s) => ({
      type: "window_function",
      fn: fnCall({}, [s]) as never,
      partitionBy: [],
      orderBy: [],
    }),
    (s) => ({
      type: "window_function",
      fn: fnCall({}) as never,
      partitionBy: [s],
      orderBy: [],
    }),
    (s) => ({
      type: "window_function",
      fn: fnCall({}) as never,
      partitionBy: [],
      orderBy: orderBy(s),
    }),
  ],
  aliased_expr: [(s) => ({ type: "aliased_expr", expr: s, alias: "a" })],
  full_text_search: [
    (s) => ({ type: "full_text_search", columns: [s], query: lit(1) }),
    (s) => ({ type: "full_text_search", columns: [c("id")], query: s }),
  ],
  tuple: [(s) => ({ type: "tuple", elements: [s] })],
  quantified: [(s) => ({ type: "quantified", quantifier: "ANY", operand: s })],
  grouping: [(s) => ({ type: "grouping", kind: "rollup", sets: [[s]] })],
  date_interval: [(s) => ({ type: "date_interval", expr: s, amount: 1, unit: "day" })],
  json_from: [
    (s) => ({ type: "json_from", kind: "array", query: s.query }),
    (s) => ({ type: "json_from", kind: "object", query: s.query }),
  ],
}

const holding = (expr: ExpressionNode) =>
  expr.type === "json_from"
    ? sel(t("plans"), { columns: [{ type: "aliased_expr", expr, alias: "a" }] })
    : sel(t("plans"), { where: expr })

describe("every expression node reaches a nested SELECT", () => {
  for (const [type, cases] of Object.entries(exprCases)) {
    if (cases === leaf) continue
    cases.forEach((build, i) => {
      it(`${type} #${i + 1}: multiTenant`, () => {
        const q = mtDb().compile(holding(build(sub())))
        expect(q.sql).toMatch(/FROM "orders" WHERE \("tenant_id" = \$\d+\)/)
      })
      it(`${type} #${i + 1}: caslAuthz`, () => {
        const q = caslDb().compile(holding(build(sub())))
        expect(q.sql).toMatch(/FROM "orders" WHERE \("authorId" = \$\d+\)/)
      })
      it(`${type} #${i + 1}: softDelete`, () => {
        const q = sdDb().compile(holding(build(sub())))
        expect(q.sql).toContain('FROM "orders" WHERE ("deleted_at" IS NULL)')
      })
    })
  }

  it("a subquery inside a named window definition is reached", () => {
    const q = mtDb().compile(
      sel(t("plans"), { windows: [{ name: "w", partitionBy: [sub()], orderBy: [] }] }),
    )
    expect(q.sql).toMatch(/FROM "orders" WHERE \("tenant_id" = \$\d+\)/)
  })

  it("a subquery inside a temporal clause is reached", () => {
    const q = mtDb("mssql").compile(
      sel({ ...t("plans"), temporal: { kind: "as_of", timestamp: sub() } }),
    )
    expect(q.sql).toMatch(/FROM \[orders\] WHERE \(\[tenant_id\] = @p\d+\)/)
  })
})
