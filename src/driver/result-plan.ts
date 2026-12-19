import type { ASTNode, ExpressionNode, SelectNode, TableRefNode } from "../ast/nodes.ts"
import { ResultDecodeError } from "../errors.ts"
import type { CodecTables } from "../query/param-codecs.ts"
import { countCodec, jsonResultCodec, measureCodec } from "../schema/codec.ts"
import type { Codec } from "../schema/codec.ts"
import type { SQLDialect } from "../types.ts"
import type { Row } from "./types.ts"

/** The columns of a result whose values need decoding, keyed by the output name. */
export interface ResultPlan {
  readonly columns: readonly {
    readonly key: string
    readonly decode: (value: unknown) => unknown
  }[]
  /** A column decodes to a `bigint`: a driver that can read integers exactly should. */
  readonly bigint: boolean
}

interface Out {
  readonly codec: Codec
  readonly table: string | undefined
  readonly column: string
}

type Source =
  | {
      readonly kind: "table"
      readonly table: string
      readonly columns: CodecTables[string]["columns"]
    }
  | { readonly kind: "derived"; readonly outputs: ReadonlyMap<string, Out> }

interface Scope {
  readonly sources: Map<string, Source>
  opaque: boolean
}

const JSON_FUNCTIONS: ReadonlySet<string> = new Set([
  "JSON_AGG",
  "JSONB_AGG",
  "JSON_ARRAYAGG",
  "JSON_GROUP_ARRAY",
  "JSON_BUILD_OBJECT",
  "JSONB_BUILD_OBJECT",
  "JSON_OBJECT",
  "JSON_GROUP_OBJECT",
  "TO_JSON",
  "TO_JSONB",
])

const KEEPS_ARGUMENT: ReadonlySet<string> = new Set(["MIN", "MAX", "COALESCE", "NULLIF"])

class Planner {
  readonly #tables: CodecTables

  constructor(tables: CodecTables) {
    this.#tables = tables
  }

  scopeOf(
    refs: readonly (TableRefNode | SelectNode["from"] | undefined)[],
    ctes: ReadonlyMap<string, ReadonlyMap<string, Out>>,
    nested: (query: SelectNode) => ReadonlyMap<string, Out>,
  ): Scope {
    const scope: Scope = { sources: new Map(), opaque: false }
    for (const ref of refs) {
      if (ref === undefined) continue
      if (ref.type === "subquery") {
        if (ref.alias === undefined) scope.opaque = true
        else scope.sources.set(ref.alias, { kind: "derived", outputs: nested(ref.query) })
        continue
      }
      if (ref.type !== "table_ref") {
        scope.opaque = true
        continue
      }
      const name = ref.alias ?? ref.name
      const cte = ctes.get(ref.name)
      if (cte !== undefined && ref.schema === undefined) {
        scope.sources.set(name, { kind: "derived", outputs: cte })
        continue
      }
      const key = ref.schema ? `${ref.schema}.${ref.name}` : ref.name
      const found = Object.hasOwn(this.#tables, key) ? this.#tables[key] : undefined
      if (found === undefined) scope.opaque = true
      else scope.sources.set(name, { kind: "table", table: ref.name, columns: found.columns })
    }
    return scope
  }

  ctesOf(node: { ctes: SelectNode["ctes"] }): Map<string, ReadonlyMap<string, Out>> {
    const ctes = new Map<string, ReadonlyMap<string, Out>>()
    for (const cte of node.ctes) ctes.set(cte.name, this.select(cte.query, ctes))
    return ctes
  }

  select(
    node: SelectNode,
    outer: ReadonlyMap<string, ReadonlyMap<string, Out>> = new Map(),
  ): Map<string, Out> {
    const ctes = node.ctes.length === 0 ? outer : new Map([...outer, ...this.ctesOf(node)])
    const scope = this.scopeOf([node.from, ...node.joins.map((j) => j.table)], ctes, (query) =>
      this.select(query, ctes),
    )
    return this.outputs(node.columns, scope)
  }

  outputs(columns: readonly ExpressionNode[], scope: Scope): Map<string, Out> {
    const out = new Map<string, Out>()
    for (const expr of columns) {
      if (expr.type === "star") {
        this.expand(expr.table, scope, out)
        continue
      }
      const key = outputName(expr)
      if (key === undefined) continue
      const tag = this.tagOf(expr, scope, key)
      if (tag !== undefined) out.set(key, tag)
      else out.delete(key)
    }
    return out
  }

  expand(alias: string | undefined, scope: Scope, out: Map<string, Out>): void {
    const sources = alias === undefined ? [...scope.sources.values()] : [scope.sources.get(alias)]
    for (const source of sources) {
      if (source === undefined) continue
      if (source.kind === "derived") {
        for (const [key, tag] of source.outputs) out.set(key, tag)
        continue
      }
      for (const [column, def] of Object.entries(source.columns)) {
        const codec = def._def.codec
        if (codec !== undefined) out.set(column, { codec, table: source.table, column })
        else out.delete(column)
      }
    }
  }

  tagOf(expr: ExpressionNode, scope: Scope, key: string): Out | undefined {
    switch (expr.type) {
      case "column_ref":
        return this.columnOf(expr.table, expr.column, scope)
      case "aliased_expr":
        return this.tagOf(expr.expr, scope, key)
      case "function_call": {
        const name = expr.name.toUpperCase()
        if (name === "COUNT") return { codec: countCodec, table: undefined, column: key }
        if (name === "SUM" || name === "AVG") {
          return { codec: measureCodec, table: undefined, column: key }
        }
        if (JSON_FUNCTIONS.has(name)) {
          return { codec: jsonResultCodec, table: undefined, column: key }
        }
        if (KEEPS_ARGUMENT.has(name) && expr.args[0] !== undefined) {
          return this.tagOf(expr.args[0], scope, key)
        }
        return undefined
      }
      case "json_access":
        return expr.operator === "->" || expr.operator === "#>"
          ? { codec: jsonResultCodec, table: undefined, column: key }
          : undefined
      default:
        return undefined
    }
  }

  columnOf(table: string | undefined, column: string, scope: Scope): Out | undefined {
    let source: Source | undefined
    if (table !== undefined) {
      source = scope.sources.get(table)
    } else {
      const owners = [...scope.sources.values()].filter((s) =>
        s.kind === "table" ? Object.hasOwn(s.columns, column) : s.outputs.has(column),
      )
      if (owners.length > 1 || (owners.length === 1 && scope.opaque)) return undefined
      source = owners[0]
    }
    if (source === undefined) return undefined
    if (source.kind === "derived") return source.outputs.get(column)
    if (!Object.hasOwn(source.columns, column)) return undefined
    const codec = source.columns[column]!._def.codec
    return codec === undefined ? undefined : { codec, table: source.table, column }
  }
}

function outputName(expr: ExpressionNode): string | undefined {
  switch (expr.type) {
    case "column_ref":
      return expr.alias ?? expr.column
    case "aliased_expr":
      return expr.alias
    case "function_call":
    case "window_function":
    case "json_access":
      return expr.alias
    default:
      return undefined
  }
}

function withLocation(error: ResultDecodeError, tag: Out): ResultDecodeError {
  return new ResultDecodeError({
    codec: error.codec,
    reason: error.reason,
    table: tag.table,
    column: tag.column,
    cause: error.cause,
  })
}

function decoderOf(tag: Out, dialect: SQLDialect): ((value: unknown) => unknown) | undefined {
  const { codec } = tag
  if (codec.passes?.decode?.includes(dialect)) return undefined
  return (value) => {
    try {
      return codec.decode(value, dialect)
    } catch (error) {
      throw error instanceof ResultDecodeError ? withLocation(error, tag) : error
    }
  }
}

const EMPTY: ResultPlan = Object.freeze({ columns: Object.freeze([]), bigint: false })

/**
 * What decoding a statement's rows needs, from its AST and the schema. A column with a plain
 * reference, an alias or a join resolves to its schema column; a computed one carries a tag from
 * the function that makes it; anything else passes through. @internal
 */
export function buildResultPlan(
  node: ASTNode,
  tables: CodecTables,
  dialect: SQLDialect,
): ResultPlan {
  const planner = new Planner(tables)
  let outputs: Map<string, Out>
  switch (node.type) {
    case "select":
      outputs = planner.select(node)
      break
    case "insert":
    case "update":
    case "delete": {
      if (node.returning.length === 0) return EMPTY
      const ctes = planner.ctesOf(node)
      const scope = planner.scopeOf([node.table], ctes, (query) => planner.select(query, ctes))
      outputs = planner.outputs(node.returning, scope)
      break
    }
    case "merge": {
      if (node.returning.length === 0) return EMPTY
      const ctes = planner.ctesOf(node)
      const scope = planner.scopeOf([node.target], ctes, (query) => planner.select(query, ctes))
      outputs = planner.outputs(node.returning, scope)
      break
    }
    default:
      return EMPTY
  }
  const columns: { key: string; decode: (value: unknown) => unknown }[] = []
  let bigint = false
  for (const [key, tag] of outputs) {
    if (tag.codec.name.startsWith("bigint")) bigint = true
    const decode = decoderOf(tag, dialect)
    if (decode !== undefined) columns.push({ key, decode })
  }
  return columns.length === 0 && !bigint ? EMPTY : { columns, bigint }
}

/** Decodes the rows in place and returns them. @internal */
export function applyResultPlan(plan: ResultPlan, rows: Row[]): Row[] {
  const columns = plan.columns
  if (columns.length === 0) return rows
  for (const row of rows) {
    for (const column of columns) {
      const value = row[column.key]
      if (value !== null && value !== undefined) row[column.key] = column.decode(value)
    }
  }
  return rows
}
