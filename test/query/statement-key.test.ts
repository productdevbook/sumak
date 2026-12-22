import { describe, expect, it } from "vitest"

import { col, eq, lit, param, subquery } from "../../src/ast/expression.ts"
import type { GraphTableNode } from "../../src/ast/graph-nodes.ts"
import { markInjected } from "../../src/ast/injected.ts"
import type {
  AliasedExprNode,
  ASTNode,
  BetweenNode,
  BinaryOpNode,
  CaseNode,
  CastNode,
  ColumnRefNode,
  DeleteNode,
  ExistsNode,
  ExpressionNode,
  FunctionCallNode,
  InNode,
  InsertNode,
  IsNullNode,
  JoinNode,
  LiteralNode,
  OrderByNode,
  ParamNode,
  RawNode,
  SelectNode,
  SourceNode,
  StarNode,
  SubqueryNode,
  TableRefNode,
  UnaryOpNode,
  UpdateNode,
} from "../../src/ast/nodes.ts"
import { createSelectNode, tableRef } from "../../src/ast/nodes.ts"
import { KeyWriter, statementKey } from "../../src/query/statement-key.ts"
import type { Codec } from "../../src/schema/codec.ts"
import { bigintCodec } from "../../src/schema/codec.ts"
import { Bound } from "../../src/utils/bind.ts"
import {
  createDeleteNode,
  createInsertNode,
  createMergeNode,
  createUpdateNode,
  selectNode,
} from "../helpers/nodes.ts"
import { keyText } from "../helpers/statement-key.ts"

/** Other values for every field a node can have: a field added to a node does not type-check here. */
type Others<N> = {
  readonly [K in Exclude<keyof N, "type">]: readonly Exclude<N[K], undefined>[]
}

interface Sample {
  readonly node: object
  readonly place: (node: any) => ASTNode
  readonly others: Readonly<Record<string, readonly unknown[]>>
}

function sample<N extends object>(
  node: N,
  place: (node: N) => ASTNode,
  others: Others<N> & object,
): Sample {
  return { node, place, others: others as unknown as Sample["others"] }
}

const where = (expr: ExpressionNode): SelectNode => ({ ...selectNode("users", "id"), where: expr })
const itself = (node: ASTNode): ASTNode => node

const id = col("id")
const name = col("name")
const one = param(0, 1)
const text = param(0, "a")
const other = selectNode("posts", "id")
const cte = { name: "c", query: other, recursive: false }
const by: OrderByNode = { expr: id, direction: "ASC" }
const codecNamed = (): Codec => ({
  name: "mine",
  encode: (value) => value as string,
  decode: (value) => value,
})
const mine = codecNamed()

const expressions = {
  column_ref: sample<ColumnRefNode>({ type: "column_ref", column: "id" }, where, {
    table: ["users", "id"],
    column: ["name", "2:id"],
    alias: ["id", "x"],
    element: ["integer"],
  }),
  literal: sample<LiteralNode>({ type: "literal", value: 1 }, where, {
    value: [2, 10, -1, 0, -0, 1.5, "1", "", "1;", true, false, null, "null", "true"],
  }),
  param: sample<ParamNode>({ type: "param", index: 0, value: 1 }, where, {
    // The place of the parameter in the statement: the cache gives every one its own.
    index: [],
    value: [
      2147483648,
      1.5,
      "1",
      1n,
      true,
      null,
      new Date(0),
      new Uint8Array(1),
      { a: 1 },
      Number.NaN,
      undefined,
      new Bound("array", [1]),
    ],
    codec: [bigintCodec, mine, codecNamed()],
    column: ["users.id", "posts.id"],
    paramType: [{ kind: "bigint" }],
    visible: [true],
    castType: ["jsonb", "int4"],
    affinity: ["integer"],
    repeat: [{}],
  }),
  binary_op: sample<BinaryOpNode>({ type: "binary_op", op: "=", left: id, right: one }, where, {
    op: ["<>", "LIKE", "AND"],
    left: [name, lit(1)],
    right: [text, id],
    escape: ["\\", "!"],
  }),
  unary_op: sample<UnaryOpNode>(
    { type: "unary_op", op: "NOT", operand: id, position: "prefix" },
    where,
    { op: ["-"], operand: [name], position: ["postfix"] },
  ),
  function_call: sample<FunctionCallNode>(
    { type: "function_call", name: "MAX", args: [id] },
    where,
    {
      name: ["MIN"],
      args: [[], [id, id], [one]],
      distinct: [true],
      filter: [eq(id, one)],
      orderBy: [[by]],
      withinGroup: [[by]],
      returningType: ["int"],
      extractField: ["YEAR"],
      isPositionCall: [true],
      isOverlayCall: [true],
      helper: ["round"],
      byName: [true],
      ignoreNulls: [true],
      rules: [{ feature: "PG_ARRAY_FNS", result: "argument", operator: "&&" }],
      alias: ["m"],
    },
  ),
  raw: sample<RawNode>({ type: "raw", sql: "DEFAULT", params: [] }, where, {
    sql: ["TRUE"],
    params: [[1]],
    // Printed by nothing; the label of the statement is on its own node.
    label: [],
    exprs: [[id]],
    repeat: [{}],
  }),
  subquery: sample<SubqueryNode>({ type: "subquery", query: other }, where, {
    query: [selectNode("posts", "title"), where(one)],
    alias: ["s"],
    columnAliases: [["a"], ["a", "b"], ["b"]],
  }),
  between: sample<BetweenNode>(
    { type: "between", expr: id, low: one, high: one, negated: false },
    where,
    { expr: [name], low: [text], high: [text], negated: [true], symmetric: [true] },
  ),
  in: sample<InNode>({ type: "in", expr: id, values: [one], negated: false }, where, {
    expr: [name],
    values: [[], [one, one], [text], [lit(1)], [one, text], [text, one], other],
    negated: [true],
    arrayType: ["int4"],
  }),
  is_null: sample<IsNullNode>({ type: "is_null", expr: id, negated: false }, where, {
    expr: [name],
    negated: [true],
  }),
  case: sample<CaseNode>({ type: "case", whens: [{ condition: id, result: one }] }, where, {
    operand: [id],
    whens: [
      [],
      [{ condition: id, result: text }],
      [{ condition: name, result: one }],
      [
        { condition: id, result: one },
        { condition: id, result: one },
      ],
    ],
    else_: [one, text],
  }),
  cast: sample<CastNode>({ type: "cast", expr: id, dataType: "int" }, where, {
    expr: [name],
    dataType: ["text"],
    exact: ["text", "value"],
  }),
  exists: sample<ExistsNode>({ type: "exists", query: other, negated: false }, where, {
    query: [selectNode("posts", "title")],
    negated: [true],
  }),
  star: sample<StarNode>({ type: "star" }, where, { table: ["users", "u"] }),
  aliased_expr: sample<AliasedExprNode>(
    { type: "aliased_expr", expr: id, alias: "a" },
    (node) => ({ ...selectNode("users"), columns: [node] }),
    { expr: [name], alias: ["b", "1:a"] },
  ),
}

const refused: {
  readonly [T in Exclude<ExpressionNode["type"], keyof typeof expressions>]: Extract<
    ExpressionNode,
    { type: T }
  >
} = {
  is_json: { type: "is_json", expr: id, negated: false },
  collate: { type: "collate", expr: id, collation: "C" },
  json_access: { type: "json_access", expr: id, path: "a", operator: "->" },
  array_expr: { type: "array_expr", elements: [one] },
  window_function: {
    type: "window_function",
    fn: { type: "function_call", name: "RANK", args: [] },
    partitionBy: [],
    orderBy: [],
  },
  full_text_search: { type: "full_text_search", columns: [id], query: text },
  tuple: { type: "tuple", elements: [id, name] },
  quantified: { type: "quantified", quantifier: "ANY", operand: one },
  grouping: { type: "grouping", kind: "cube", sets: [[id]] },
  date_interval: { type: "date_interval", expr: id, amount: 1, unit: "day" },
  json_from: { type: "json_from", kind: "array", query: other },
}

const statements = {
  select: sample<SelectNode>(selectNode("users", "id"), itself, {
    distinct: [true],
    distinctOn: [[id]],
    columns: [[], [name], [id, name], [name, id], [id, id]],
    from: [tableRef("posts"), tableRef("users", "u"), subquery(other, "users")],
    joins: [[{ type: "join", joinType: "CROSS", table: tableRef("posts") }]],
    where: [eq(id, one), eq(id, text), eq(id, lit(1))],
    groupBy: [[id], [id, name]],
    having: [eq(id, one)],
    orderBy: [[by], [by, by]],
    limit: [lit(1), lit(2), one],
    withTies: [true],
    offset: [lit(1), lit(2), one],
    ctes: [[cte]],
    setOp: [{ op: "UNION", query: other }],
    lock: [{ mode: "UPDATE" }, { mode: "SHARE", skipLocked: true }],
    windows: [[{ name: "w", partitionBy: [], orderBy: [] }]],
    flags: [1],
    softDeleteMode: ["include", "only"],
    crossTenantReason: ["report"],
    label: ["a", "b"],
    options: [{ mssql: ["RECOMPILE"] }],
    guard: [() => {}],
  }),
  insert: sample<InsertNode>(
    { ...createInsertNode(tableRef("users")), columns: ["id"], values: [[one]] },
    itself,
    {
      insertMode: ["INSERT OR IGNORE", "INSERT OR REPLACE"],
      table: [tableRef("posts")],
      columns: [["name"], ["id", "name"]],
      values: [[[text]], [[one], [one]], [[one], [text]], [[text], [one]], [[one, one]]],
      returning: [[id], [name]],
      onConflict: [{ columns: ["id"], action: "nothing" }],
      onDuplicateKeyUpdate: [[{ column: "id", value: one }]],
      ctes: [[cte]],
      source: [other],
      defaultValues: [true],
      unnest: [{}],
      overriding: ["SYSTEM", "USER"],
      flags: [1],
      label: ["a"],
    },
  ),
  update: sample<UpdateNode>(
    {
      ...createUpdateNode(tableRef("users")),
      set: [{ column: "name", value: text }],
      where: eq(id, one),
    },
    itself,
    {
      table: [tableRef("posts")],
      set: [
        [{ column: "id", value: text }],
        [{ column: "name", value: one }],
        [
          { column: "name", value: text },
          { column: "name", value: text },
        ],
      ],
      where: [eq(name, one), markInjected(eq(id, one), "tenant")],
      returning: [[id]],
      from: [tableRef("posts")],
      joins: [[{ type: "join", joinType: "CROSS", table: tableRef("posts") }]],
      ctes: [[cte]],
      orderBy: [[], [by]],
      limit: [lit(1), one],
      primaryKey: [[], ["id"]],
      flags: [1],
      softDeleteMode: ["include"],
      allRows: [true],
      label: ["a"],
    },
  ),
  delete: sample<DeleteNode>(
    { ...createDeleteNode(tableRef("users")), where: eq(id, one) },
    itself,
    {
      table: [tableRef("posts")],
      where: [eq(name, one), markInjected(eq(id, one), "tenant")],
      returning: [[id]],
      ctes: [[cte]],
      using: [tableRef("posts")],
      joins: [[{ type: "join", joinType: "CROSS", table: tableRef("posts") }]],
      orderBy: [[], [by]],
      limit: [lit(1), one],
      primaryKey: [[], ["id"]],
      flags: [1],
      allRows: [true],
      label: ["a"],
    },
  ),
}

const refusedStatements: {
  readonly [
    T in Exclude<ASTNode["type"], ExpressionNode["type"] | keyof typeof statements>
  ]: Extract<ASTNode, { type: T }>
} = {
  merge: createMergeNode(tableRef("users"), tableRef("posts"), "posts", eq(id, one)),
  explain: { type: "explain", statement: other },
}

const parts = {
  table: sample<TableRefNode>(
    tableRef("users"),
    (from) => ({ ...selectNode("users", "id"), from }),
    {
      name: ["posts", "1:users"],
      alias: ["u", "users"],
      schema: ["app", "u"],
      catalog: ["main", "u"],
      temporal: [{ kind: "all" }],
      sample: [{ method: "system", percent: 10 }],
      hints: [{ mssql: { table: ["NOLOCK"] } }],
    },
  ),
  join: sample<JoinNode>(
    { type: "join", joinType: "INNER", table: tableRef("posts") },
    (join) => ({ ...selectNode("users", "id"), joins: [join] }),
    {
      joinType: ["LEFT", "CROSS"],
      table: [tableRef("tags"), subquery(other, "posts")],
      on: [eq(id, name), eq(id, one)],
      lateral: [true],
    },
  ),
  order: sample<OrderByNode>(by, (term) => ({ ...selectNode("users", "id"), orderBy: [term] }), {
    expr: [name, lit(1)],
    direction: ["DESC"],
    nulls: ["FIRST", "LAST"],
  }),
}

type RefusedSource = GraphTableNode | Exclude<SourceNode, TableRefNode | SubqueryNode>

const refusedSources: {
  readonly [T in RefusedSource["type"]]: Extract<RefusedSource, { type: T }>
} = {
  values_clause: { type: "values_clause", rows: [[one]], alias: "v", columnAliases: ["a"] },
  table_function: {
    type: "table_function",
    fn: "generate_series",
    args: [one, one],
    alias: "g",
    columns: ["n"],
  },
  graph_table: {
    type: "graph_table",
    graph: "g",
    match: { type: "graph_pattern", pattern: "(a)", paramValues: [] },
    columns: [],
  },
}

/** The fields a key may leave out, because nothing that a compile returns depends on them. */
const UNREAD = new Set(["param.index", "raw.label"])

describe("the key of a statement", () => {
  const samples: [string, Sample][] = Object.entries({ ...expressions, ...statements, ...parts })

  it.each(samples)("%s: every field changes the key or keeps the statement out", (kind, given) => {
    const { node, place, others } = given
    const keys = [keyText(statementKey(place(node)))]
    expect(keys[0]).toBeDefined()
    for (const [field, values] of Object.entries(others)) {
      if (!UNREAD.has(`${kind}.${field}`)) expect(values.length, field).toBeGreaterThan(0)
      for (const value of values) {
        const key = keyText(statementKey(place({ ...node, [field]: value })))
        if (key === undefined) continue
        expect(keys, field).not.toContain(key)
        keys.push(key)
      }
    }
  })

  it.each(Object.entries(refused))("%s keeps a statement out", (_type, node) => {
    expect(statementKey(where(node))).toBeUndefined()
    expect(statementKey({ ...selectNode("users"), columns: [node] })).toBeUndefined()
    expect(statementKey(where(eq(id, node)))).toBeUndefined()
  })

  it.each(Object.entries(refusedStatements))(
    "a statement of the type %s has none",
    (_type, node) => {
      expect(statementKey(node)).toBeUndefined()
    },
  )

  it.each(Object.entries(refusedSources))(
    "the source %s keeps a statement out",
    (_type, source) => {
      expect(statementKey({ ...selectNode("users"), from: source })).toBeUndefined()
      if (source.type === "graph_table") return
      const joins: JoinNode[] = [{ type: "join", joinType: "CROSS", table: source }]
      expect(statementKey({ ...selectNode("users"), joins })).toBeUndefined()
    },
  )

  it("does not have a literal of a type that literals do not have", () => {
    const value = 1n as unknown as LiteralNode["value"]
    expect(statementKey(where({ type: "literal", value }))).toBeUndefined()
  })

  it("does not let a part of a name pass for the next part", () => {
    const from = (table: string, alias: string): ASTNode => ({
      ...createSelectNode(),
      columns: [id],
      from: tableRef(table, alias),
    })
    const names = ["a", "1:a", "a1:a", "-", "a-", "", "1:", 't1:a"', "0("]
    const keys = names.flatMap((a) => names.map((b) => keyText(statementKey(from(a, b)))))
    expect(new Set(keys).size).toBe(names.length ** 2)
  })

  it("does not let the end of a list pass for what follows it", () => {
    const columns = (...list: ExpressionNode[]): ASTNode => ({
      ...selectNode("users"),
      columns: list,
    })
    const lists = [
      [id],
      [id, id],
      [one],
      [one, one],
      [one, one, one],
      [one, id, one],
      [one, one, id],
      [id, one, one],
      [one, text],
      [text, one],
      [lit(1), one],
      [one, lit(1)],
    ]
    const keys = lists.map((list) => keyText(statementKey(columns(...list))))
    expect(new Set(keys).size).toBe(lists.length)
  })

  it("has the qualifier that is taken off, which changes the text", () => {
    const node = where(eq(col("id", "users"), one))
    const keys = [undefined, "users", "u"].map((alias) => keyText(statementKey(node, alias)))
    expect(new Set(keys).size).toBe(3)
  })

  it("has one hash for equal tokens, and says whether tokens are its own", () => {
    const writer = new KeyWriter()
    const node = (value: unknown, column = "id") => where(eq(col(column), param(0, value)))
    expect(writer.write(node(1))).toBe(true)
    const { hash } = writer
    const tokens = writer.tokens()
    expect(writer.write(node(2))).toBe(true)
    expect(writer.hash).toBe(hash)
    expect(writer.is(tokens)).toBe(true)
    for (const other of [node("2"), node(1.5), node(1, "name"), node(1, "di")]) {
      expect(writer.write(other)).toBe(true)
      expect(writer.is(tokens)).toBe(false)
    }
    expect(writer.write(selectNode("users", "id"))).toBe(true)
    expect(writer.is(tokens)).toBe(false)
  })

  it("gives up on a statement that is too long to look up", () => {
    const conditions = (count: number): ExpressionNode => {
      let expr: ExpressionNode = eq(id, one)
      for (let i = 1; i < count; i++) {
        expr = { type: "binary_op", op: "AND", left: expr, right: eq(name, text) }
      }
      return expr
    }
    expect(statementKey(where(conditions(50)))).toBeDefined()
    expect(statementKey(where(conditions(5000)))).toBeUndefined()
    expect(statementKey(selectNode("users", "x".repeat(9000)))).toBeUndefined()
    const values = Array.from({ length: 5000 }, (_, i) => param(0, i))
    expect(statementKey(where({ type: "in", expr: id, values, negated: false }))).toBeDefined()
  })
})
