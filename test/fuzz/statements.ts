import fc from "fast-check"

import { shareGroupValues } from "../../src/ast/group-values.ts"
import type {
  ASTNode,
  DeleteNode,
  ExpressionNode,
  InsertNode,
  JoinNode,
  MergeNode,
  OrderByNode,
  ParamNode,
  SelectNode,
  UpdateNode,
} from "../../src/ast/nodes.ts"
import { QueryFlags, createSelectNode, tableRef } from "../../src/ast/nodes.ts"
import { ASTWalker } from "../../src/ast/walker.ts"
import {
  bigint,
  boolean,
  customType,
  integer,
  jsonb,
  numeric,
  serial,
  text,
  timestamptz,
} from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { exprSentinel, paramSentinel } from "../../src/utils/raw-sentinel.ts"
import {
  createDeleteNode,
  createInsertNode,
  createMergeNode,
  createUpdateNode,
} from "../helpers/nodes.ts"

const flagged = (mark: string) =>
  customType<{ data: string }>({
    dataType: "text",
    codec: {
      name: "flagged",
      encode: (value) => `${mark}${String(value)}`,
      decode: (value) => String(value).slice(mark.length),
    },
  })

/** `tag` has the same name in both tables, and a codec of the same name that writes another text. */
export const schema = defineSchema({
  casing: "snake_case",
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      email: text().sensitive(),
      isActive: boolean(),
      balance: numeric(12, 2),
      total: bigint(),
      seenAt: timestamptz(),
      settings: jsonb(),
      tag: flagged("u:")(),
    },
    posts: {
      id: serial().primaryKey(),
      userId: integer().notNull(),
      total: numeric(8),
      tag: flagged("p:")(),
    },
  },
})

const COLUMNS = [
  "id",
  "name",
  "email",
  "isActive",
  "balance",
  "total",
  "seenAt",
  "settings",
  "tag",
  "userId",
]

const value: fc.Arbitrary<unknown> = fc.oneof(
  { weight: 12, arbitrary: fc.integer({ min: -3, max: 3 }) },
  { weight: 9, arbitrary: fc.constantFrom("", "a", "1", "2024-01-01", "x' OR 1=1 --") },
  { weight: 3, arbitrary: fc.constantFrom(2147483647, 2147483648, 2 ** 60, 1.5, -0) },
  {
    weight: 3,
    arbitrary: fc.constantFrom<unknown>(true, false, null, 1n, 10_000_000_000n, 2n ** 70n),
  },
  { weight: 3, arbitrary: fc.constantFrom<unknown>(new Date(0), new Uint8Array([1])) },
  {
    weight: 1,
    arbitrary: fc.constantFrom<unknown>(Number.NaN, new Date(Number.NaN), { a: 1 }, [1, 2]),
  },
)

const rarely = <T>(arbitrary: fc.Arbitrary<T>): fc.Arbitrary<T | undefined> =>
  fc.oneof({ weight: 5, arbitrary: fc.constant(undefined) }, { weight: 1, arbitrary })

const param: fc.Arbitrary<ParamNode> = value.map((v) => ({ type: "param", index: 0, value: v }))

const literal: fc.Arbitrary<ExpressionNode> = fc
  .constantFrom(0, 1, 2, -1, 1.5, "a", "", "it's", true, false, null)
  .map((v) => ({ type: "literal", value: v }))

const columnRef: fc.Arbitrary<ExpressionNode> = fc
  .record({
    table: fc.option(fc.constantFrom("users", "posts", "u"), { nil: undefined }),
    column: fc.constantFrom(...COLUMNS),
  })
  .map((ref) => ({ type: "column_ref", ...ref }))

const defaultCell: ExpressionNode = { type: "raw", sql: "DEFAULT", params: [] }

// Not an interface: fast-check ties only what extends Record<string, unknown>.
type Tied = {
  expr: ExpressionNode
  select: SelectNode
}

const { expr, select } = fc.letrec<Tied>((tie) => {
  const some = tie("expr")
  const list = fc.array(some, { maxLength: 3 })
  const order: fc.Arbitrary<OrderByNode> = fc.record({
    expr: columnRef,
    direction: fc.constantFrom("ASC" as const, "DESC" as const),
    nulls: fc.option(fc.constantFrom("FIRST" as const, "LAST" as const), { nil: undefined }),
  })
  const from = fc.oneof(
    { weight: 4, arbitrary: fc.constantFrom(tableRef("users"), tableRef("posts")) },
    { weight: 1, arbitrary: fc.constantFrom(tableRef("users", "u"), tableRef("posts", "users")) },
    {
      weight: 1,
      arbitrary: tie("select").map((query) => ({ type: "subquery" as const, query, alias: "u" })),
    },
  )
  const join: fc.Arbitrary<JoinNode> = fc.record({
    type: fc.constant("join" as const),
    joinType: fc.constantFrom("INNER" as const, "LEFT" as const),
    table: fc.constantFrom(tableRef("posts"), tableRef("users", "u")),
    on: some,
  })
  const count = fc.oneof(
    { weight: 12, arbitrary: fc.constant(undefined) },
    {
      weight: 7,
      arbitrary: fc
        .integer({ min: 0, max: 3 })
        .map((n): ExpressionNode => ({ type: "literal", value: n })),
    },
    { weight: 1, arbitrary: param },
  )
  return {
    expr: fc.oneof(
      { maxDepth: 3, depthSize: "small" },
      columnRef,
      param,
      literal,
      fc.record({
        type: fc.constant("binary_op" as const),
        op: fc.constantFrom("=", "<>", "<", "AND", "OR", "LIKE", "+"),
        left: some,
        right: some,
      }),
      // What a condition mostly is: a column next to a value, which gets the codec of the column.
      fc.record({
        type: fc.constant("binary_op" as const),
        op: fc.constantFrom("=", ">="),
        left: columnRef,
        right: param,
      }),
      fc.record({
        type: fc.constant("in" as const),
        expr: columnRef,
        values: fc.oneof(fc.array(param, { maxLength: 4 }), tie("select")),
        negated: fc.boolean(),
      }),
      fc.record({
        type: fc.constant("between" as const),
        expr: columnRef,
        low: param,
        high: param,
        negated: fc.boolean(),
      }),
      fc.record({ type: fc.constant("is_null" as const), expr: some, negated: fc.boolean() }),
      fc.record({
        type: fc.constant("unary_op" as const),
        op: fc.constant("NOT"),
        operand: some,
        position: fc.constant("prefix" as const),
      }),
      fc.record({
        type: fc.constant("case" as const),
        operand: rarely(some),
        whens: fc.array(fc.record({ condition: some, result: some }), {
          minLength: 1,
          maxLength: 2,
        }),
        else_: fc.option(some, { nil: undefined }),
      }),
      fc.record({
        type: fc.constant("cast" as const),
        expr: some,
        dataType: fc.constantFrom("integer", "text"),
      }),
      fc.record({
        type: fc.constant("function_call" as const),
        name: fc.constantFrom(
          "COALESCE",
          "NULLIF",
          "GREATEST",
          "CONCAT",
          "JSON_BUILD_OBJECT",
          "COUNT",
          "MAX",
          "SUM",
          "LOWER",
          "POWER",
        ),
        args: fc.array(some, { minLength: 1, maxLength: 3 }),
        distinct: rarely(fc.constant(true)),
      }),
      fc.record({
        type: fc.constant("function_call" as const),
        name: fc.constant("POSITION"),
        args: fc.tuple(some, some),
        isPositionCall: fc.constant(true),
      }),
      fc.record({
        type: fc.constant("exists" as const),
        query: tie("select"),
        negated: fc.boolean(),
      }),
      fc.record({ type: fc.constant("subquery" as const), query: tie("select") }),
      fc.record({
        type: fc.constant("window_function" as const),
        fn: fc.oneof(
          fc.constant({ type: "function_call" as const, name: "RANK", args: [] }),
          fc.record({
            type: fc.constant("function_call" as const),
            name: fc.constantFrom("SUM", "LAG"),
            args: fc.array(columnRef, { minLength: 1, maxLength: 1 }),
          }),
        ),
        partitionBy: fc.array(columnRef, { maxLength: 1 }),
        orderBy: fc.array(order, { maxLength: 1 }),
      }),
      fc.record({
        type: fc.constant("date_interval" as const),
        expr: columnRef,
        amount: fc.constantFrom(1, -1, 2),
        unit: fc.constantFrom("day" as const, "month" as const),
      }),
      fc.record({
        type: fc.constant("raw" as const),
        sql: fc.constantFrom("1 = 1", "TRUE", "DEFAULT"),
        params: fc.constant([]),
      }),
      fc.record({
        type: fc.constant("raw" as const),
        sql: fc.constantFrom(`(${exprSentinel(0)}) IS TRUE`, `NOT ${exprSentinel(0)}`),
        params: fc.constant([]),
        exprs: fc.tuple(some),
      }),
      // A part the key does not write: a statement that has one must be compiled as before.
      fc.record({
        type: fc.constant("raw" as const),
        sql: fc.constant(`${paramSentinel(0)} = 1`),
        params: fc.tuple(fc.integer({ min: 0, max: 2 })),
      }),
      fc.record({
        type: fc.constant("json_access" as const),
        expr: columnRef,
        path: fc.constantFrom("a", "b"),
        operator: fc.constantFrom("->" as const, "->>" as const),
      }),
      fc.record({
        type: fc.constant("collate" as const),
        expr: columnRef,
        collation: fc.constantFrom("C", "B"),
      }),
    ) as fc.Arbitrary<ExpressionNode>,
    select: fc
      .record({
        distinct: fc.boolean(),
        columns: fc.oneof(
          fc.constant<ExpressionNode[]>([{ type: "star" }]),
          fc.array(
            fc
              .record({ expr: some, alias: fc.constantFrom("a", "b", "1:a", 'q"') })
              .map((item): ExpressionNode => ({ type: "aliased_expr", ...item })),
            { minLength: 1, maxLength: 2 },
          ),
        ),
        from,
        joins: fc.array(join, { maxLength: 1 }),
        where: fc.option(some, { nil: undefined, freq: 4 }),
        groupBy: fc.oneof(
          { weight: 5, arbitrary: fc.constant<ExpressionNode[]>([]) },
          { weight: 1, arbitrary: list },
        ),
        having: rarely(some),
        orderBy: fc.array(order, { maxLength: 2 }),
        limit: count,
        offset: count,
        label: rarely(fc.constantFrom("x", "y")),
        softDeleteMode: rarely(fc.constantFrom("include" as const, "only" as const)),
        flags: rarely(fc.constant(QueryFlags.CrossTenantOptOut)),
      })
      .map((parts): SelectNode => ({ ...createSelectNode(), ...parts })),
  }
})

/** A select marked as the builder marks one: `withOtherValues` marks it when the values are set. */
const MARKED = "marked"

/** Copies of one expression in every clause, each with a value of its own that may be the same. */
const grouped: fc.Arbitrary<SelectNode> = fc
  .record({
    name: fc.constantFrom("CONCAT", "GREATEST"),
    values: fc.tuple(param, param, param, param),
    form: fc.constantFrom("group" as const, "distinct" as const, "value" as const),
    having: fc.boolean(),
    label: fc.option(fc.constant(MARKED), { nil: undefined }),
  })
  .map(({ name, values, form, having, label }) => {
    const [output, key, copy, order] = values.map((v): ExpressionNode => ({
      type: "function_call",
      name,
      args: [{ type: "column_ref", column: "name" }, v],
    })) as [ExpressionNode, ExpressionNode, ExpressionNode, ExpressionNode]
    const node: SelectNode = {
      ...createSelectNode(),
      from: tableRef("users"),
      distinct: form === "distinct",
      columns: [
        { type: "aliased_expr", expr: output, alias: "a" },
        {
          type: "aliased_expr",
          expr: { type: "function_call", name: "LOWER", args: [copy] },
          alias: "b",
        },
      ],
      groupBy: form === "group" ? [key] : form === "value" ? [values[1]] : [],
      orderBy: [{ expr: order, direction: "ASC" }],
    }
    if (having && form === "group") {
      node.having = { type: "binary_op", op: "<>", left: copy, right: values[0] }
    }
    if (label !== undefined) node.label = label
    return node
  })

const table = fc.constantFrom(tableRef("users"), tableRef("posts"))

/** WITH queries, set operations and locks stand around whole statements only, which keeps them small. */
const compound: fc.Arbitrary<SelectNode> = fc
  .record({
    node: select,
    ctes: fc.array(
      fc.record({
        name: fc.constantFrom("c", "posts"),
        query: select,
        recursive: fc.constant(false),
        materialized: rarely(fc.boolean()),
      }),
      { maxLength: 1 },
    ),
    operands: fc.array(
      fc.record({
        op: fc.constantFrom("UNION" as const, "UNION ALL" as const, "EXCEPT" as const),
        query: select,
      }),
      { maxLength: 2 },
    ),
    lock: rarely(fc.constantFrom({ mode: "UPDATE" as const }, { mode: "SHARE" as const })),
  })
  .map(({ node, ctes, operands, lock }) => {
    let setOp: SelectNode["setOp"]
    for (const operand of operands) {
      setOp = setOp === undefined ? operand : { ...operand, left: setOp }
    }
    const whole: SelectNode = { ...node, ctes }
    if (setOp !== undefined) whole.setOp = setOp
    if (lock !== undefined) whole.lock = lock
    return whole
  })
const returning = fc.oneof(
  { weight: 3, arbitrary: fc.constant<ExpressionNode[]>([]) },
  { weight: 1, arbitrary: fc.array(columnRef, { minLength: 1, maxLength: 2 }) },
)
const flag = fc.option(fc.constant(true), { nil: undefined, freq: 2 })

const assignment = fc.record({ column: fc.constantFrom(...COLUMNS), value: expr })

const insert: fc.Arbitrary<InsertNode> = fc
  .uniqueArray(fc.constantFrom(...COLUMNS), { minLength: 1, maxLength: 3 })
  .chain((columns) =>
    fc.record({
      table,
      columns: fc.constant(columns),
      values: fc.array(
        fc.array(
          fc.oneof(
            { weight: 6, arbitrary: param },
            { weight: 1, arbitrary: fc.constant(defaultCell) },
            { weight: 1, arbitrary: literal },
          ),
          { minLength: columns.length, maxLength: columns.length },
        ),
        { minLength: 1, maxLength: 4 },
      ),
      returning,
      onConflict: rarely(
        fc.record({
          columns: fc.constant<string[]>(["id"]),
          action: fc.oneof(
            fc.constant("nothing" as const),
            fc.record({ set: fc.array(assignment, { minLength: 1, maxLength: 2 }) }),
          ),
          where: rarely(expr),
        }),
      ),
    }),
  )
  .map(({ onConflict, ...parts }) => ({
    ...createInsertNode(parts.table),
    ...parts,
    ...(onConflict === undefined ? {} : { onConflict }),
  }))

const update: fc.Arbitrary<UpdateNode> = fc
  .record({
    table,
    set: fc.array(assignment, { minLength: 1, maxLength: 2 }),
    where: fc.option(expr, { nil: undefined }),
    allRows: flag,
    returning,
  })
  .map((parts) => ({ ...createUpdateNode(parts.table), ...parts }))

const remove: fc.Arbitrary<DeleteNode> = fc
  .record({ table, where: fc.option(expr, { nil: undefined }), allRows: flag, returning })
  .map((parts) => ({ ...createDeleteNode(parts.table), ...parts }))

const merge: fc.Arbitrary<MergeNode> = fc
  .record({
    on: expr,
    condition: rarely(expr),
    set: fc.array(assignment, { minLength: 1, maxLength: 2 }),
    column: fc.constantFrom(...COLUMNS),
    value: param,
  })
  .map(({ on, condition, set, column, value }) => ({
    ...createMergeNode(tableRef("users"), tableRef("posts", "p"), "p", on),
    whens: [
      { type: "matched", action: "update", set, ...(condition === undefined ? {} : { condition }) },
      { type: "not_matched", columns: [column], values: [value] },
    ],
  }))

export const statement: fc.Arbitrary<ASTNode> = fc.oneof(
  { weight: 4, arbitrary: select },
  { weight: 1, arbitrary: grouped },
  { weight: 3, arbitrary: compound },
  { weight: 1, arbitrary: merge },
  { weight: 2, arbitrary: insert },
  { weight: 1, arbitrary: update },
  { weight: 1, arbitrary: remove },
)

function next(value: unknown, n: number): unknown {
  switch (typeof value) {
    case "number":
      return n === 4 ? Number.NaN : value + n
    case "string":
      return `${value}${n}`
    case "bigint":
      return value + BigInt(n)
    case "boolean":
      return n % 2 === 0 ? value : !value
    default:
      if (value instanceof Date) return new Date(n === 4 ? Number.NaN : value.getTime() + n)
      return value
  }
}

class OtherValues extends ASTWalker {
  readonly #n: number

  constructor(n: number) {
    super()
    this.#n = n
  }

  override visitExpression(node: ExpressionNode): ExpressionNode {
    if (node.type !== "param") return super.visitExpression(node)
    return { ...node, value: next(node.value, this.#n) }
  }
}

/** The statement as call number `n` of a program sends it: the same structure, other values. */
export function withOtherValues(node: ASTNode, n: number): ASTNode {
  const given = n === 0 ? node : new OtherValues(n).visitNode(node)
  return given.type === "select" && given.label === MARKED ? shareGroupValues(given) : given
}
