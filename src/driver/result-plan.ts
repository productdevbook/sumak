import type {
  ASTNode,
  ExpressionNode,
  SelectNode,
  TableFunctionNode,
  TableRefNode,
} from "../ast/nodes.ts"
import { ResultDecodeError } from "../errors.ts"
import type { CodecTables } from "../query/param-codecs.ts"
import { resolveColumn, scopeOf, statementRefs } from "../query/scope-resolve.ts"
import type { Scope as ScopeOf } from "../query/scope-resolve.ts"
import {
  bigintCodec,
  countCodec,
  elementCodecOf,
  jsonResultCodec,
  measureCodec,
} from "../schema/codec.ts"
import type { Codec } from "../schema/codec.ts"
import type { SQLDialect } from "../types.ts"
import { arrayElementOf } from "../utils/array-element.ts"
import {
  hasCutAggregate,
  hasJsonAggregate,
  isTextAggregateName,
  PACKET_COLUMN,
} from "../utils/json-aggregate.ts"
import { parseJsonText } from "../utils/json-text.ts"
import { utf8Length } from "../utils/utf8.ts"
import type { Row } from "./types.ts"

/** The columns of a result whose values need decoding, keyed by the output name. */
export interface ResultPlan {
  readonly columns: readonly {
    readonly key: string
    readonly decode: (value: unknown) => unknown
  }[]
  /** A column decodes to a `bigint`: a driver that can read integers exactly should. */
  readonly bigint: boolean
  /**
   * The outputs that hold a JSON aggregate the server may have cut (MariaDB). The rows carry
   * `sumak_packet`, the size it cuts at.
   */
  readonly aggregates?: readonly string[]
  /** The same for a text aggregate, whose value is not parsed. Set only next to `aggregates`. */
  readonly texts?: readonly string[]
}

interface Out {
  readonly codec: Codec
  readonly table: string | undefined
  readonly column: string
  /** The value is, or is made from, an aggregate of this kind that the server may cut. */
  readonly aggregate?: "json" | "text"
}

type Tables = CodecTables[string]
type Scope = ScopeOf<Tables, ReadonlyMap<string, Out>>
type Ctes = ReadonlyMap<string, ReadonlyMap<string, Out>>

/** Where an expression stands: the scopes it sees, the innermost last, and the CTEs in reach. */
interface Place {
  readonly scopes: readonly Scope[]
  readonly ctes: Ctes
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

const JSON_HELPERS: ReadonlySet<string> = new Set(["jsonConcat", "jsonDeletePath", "jsonSet"])

const KEEPS_ARGUMENT: ReadonlySet<string> = new Set(["MIN", "MAX", "COALESCE", "NULLIF"])

const textCodec: Codec<unknown> = {
  name: "text",
  encode: (value) => value as string,
  decode: (value) => value,
  passes: { decode: ["pg", "mysql", "sqlite", "mssql"] },
}

/** The output of a set operation, when another operand holds an aggregate that may be cut. */
function withAggregateOf(out: Out | undefined, operand: Out): Out {
  return { ...(out ?? operand), aggregate: out?.aggregate ?? operand.aggregate }
}

/** MariaDB sends the JSON of `JSON_TABLE` as text the driver does not parse. */
const jsonTextCodec: Codec<unknown> = {
  name: "json",
  encode: jsonResultCodec.encode,
  decode(value) {
    if (typeof value !== "string") return value
    try {
      return parseJsonText(value)
    } catch (error) {
      throw new ResultDecodeError({
        codec: "json",
        reason: "the text is not valid JSON",
        cause: error,
      })
    }
  },
}

class Planner {
  readonly #tables: CodecTables
  readonly #mariadb: boolean

  constructor(tables: CodecTables, mariadb: boolean) {
    this.#tables = tables
    this.#mariadb = mariadb
  }

  scopeOf(
    refs: readonly (TableRefNode | SelectNode["from"] | undefined)[],
    ctes: Ctes,
    nested: (query: SelectNode) => ReadonlyMap<string, Out>,
  ): Scope {
    return scopeOf(refs, this.#tables, ctes, nested, undefined, (source, left) =>
      this.functionOutputs(source, left),
    )
  }

  functionOutputs(source: TableFunctionNode, left: Scope): Map<string, Out> {
    const out = new Map<string, Out>()
    const tag = (column: string, codec: Codec): void => {
      out.set(column, { codec, table: undefined, column })
    }
    const [first] = source.columns as [string, ...string[]]
    switch (source.fn) {
      case "generate_series":
        tag(first, measureCodec)
        break
      case "json_elements":
        if (source.element === "json") {
          tag(first, this.#mariadb ? jsonTextCodec : jsonResultCodec)
        } else if (source.element !== "text") tag(first, measureCodec)
        break
      case "json_entries":
        tag("value", jsonResultCodec)
        break
      case "unnest": {
        const codec = this.elementCodec(source.args[0]!, left)
        if (codec !== undefined) tag(first, codec)
        if (source.ordinality === true) tag(source.columns[1]!, countCodec)
        break
      }
      case "string_split":
        break
    }
    return out
  }

  elementCodec(array: ExpressionNode, left: Scope): Codec | undefined {
    if (array.type === "param") {
      const kind = arrayElementOf(array.value)?.kind
      return kind === "number" ? measureCodec : kind === "bigint" ? bigintCodec : undefined
    }
    const column = this.tagOf(array, { scopes: [left], ctes: new Map() }, "")
    return column === undefined ? undefined : elementCodecOf(column.codec)
  }

  ctesOf(node: { ctes: SelectNode["ctes"] }): Map<string, ReadonlyMap<string, Out>> {
    const ctes = new Map<string, ReadonlyMap<string, Out>>()
    for (const cte of node.ctes) ctes.set(cte.name, this.select(cte.query, ctes))
    return ctes
  }

  select(node: SelectNode, outer: Ctes = new Map()): Map<string, Out> {
    const place = this.placeOf(node, { scopes: [], ctes: outer })
    const out = this.outputs(node.columns, place)
    for (const query of this.operandsToCheck(node)) {
      for (const [key, tag] of this.select(query, place.ctes)) {
        if (tag.aggregate !== undefined) out.set(key, withAggregateOf(out.get(key), tag))
      }
    }
    return out
  }

  /** The other operands of a set operation: one may hold a cut aggregate where the first has none. */
  operandsToCheck(node: SelectNode): SelectNode[] {
    const operands: SelectNode[] = []
    if (!this.#mariadb) return operands
    for (let op = node.setOp; op !== undefined; op = op.left) operands.push(op.query)
    return operands
  }

  placeOf(node: SelectNode, outer: Place): Place {
    const ctes =
      node.ctes.length === 0 ? outer.ctes : new Map([...outer.ctes, ...this.ctesOf(node)])
    const scope = this.scopeOf([node.from, ...node.joins.map((j) => j.table)], ctes, (query) =>
      this.select(query, ctes),
    )
    return { scopes: [...outer.scopes, scope], ctes }
  }

  /** A one-column subquery used as a value decodes like that column. */
  scalar(query: SelectNode, outer: Place, key: string): Out | undefined {
    const [only, ...rest] = query.columns
    if (only === undefined || rest.length > 0) return undefined
    const place = this.placeOf(query, outer)
    let out: Out | undefined
    if (only.type === "star") {
      const outputs = [...this.outputs(query.columns, place).values()]
      out = outputs.length === 1 ? outputs[0] : undefined
    } else out = this.tagOf(only, place, key)
    for (const operand of this.operandsToCheck(query)) {
      const tag = this.scalar(operand, { scopes: outer.scopes, ctes: place.ctes }, key)
      if (tag?.aggregate !== undefined) out = withAggregateOf(out, tag)
    }
    return out
  }

  outputs(columns: readonly ExpressionNode[], place: Place): Map<string, Out> {
    const out = new Map<string, Out>()
    for (const expr of columns) {
      if (expr.type === "star") {
        this.expand(expr.table, place.scopes.at(-1)!, out)
        continue
      }
      const key = outputName(expr)
      if (key === undefined) continue
      const tag = this.tagOf(expr, place, key)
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
      for (const [column, def] of Object.entries(source.table.columns)) {
        const codec = def._def.codec
        if (codec !== undefined) out.set(column, { codec, table: source.name, column })
        else out.delete(column)
      }
    }
  }

  tagOf(expr: ExpressionNode, place: Place, key: string): Out | undefined {
    switch (expr.type) {
      case "column_ref":
        return this.columnOf(expr.table, expr.column, place)
      case "aliased_expr":
      case "collate":
        return this.tagOf(expr.expr, place, key)
      case "subquery":
        return this.scalar(expr.query, place, key)
      case "function_call": {
        const name = expr.name.toUpperCase()
        if (name === "COUNT") return { codec: countCodec, table: undefined, column: key }
        if (name === "SUM" || name === "AVG" || name === "GENERATE_SERIES") {
          return { codec: measureCodec, table: undefined, column: key }
        }
        if (
          JSON_FUNCTIONS.has(name) ||
          (expr.helper !== undefined && JSON_HELPERS.has(expr.helper))
        ) {
          const aggregate = hasJsonAggregate(expr) ? "json" : undefined
          return { codec: jsonResultCodec, table: undefined, column: key, aggregate }
        }
        if (this.#mariadb && isTextAggregateName(name)) {
          return { codec: textCodec, table: undefined, column: key, aggregate: "text" }
        }
        if (KEEPS_ARGUMENT.has(name) && expr.args[0] !== undefined) {
          return this.tagOf(expr.args[0], place, key)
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

  columnOf(table: string | undefined, column: string, place: Place): Out | undefined {
    const found = resolveColumn(place.scopes, table, column, (s, c) =>
      s.kind === "table" ? Object.hasOwn(s.table.columns, c) : s.outputs.has(c),
    )
    if (found.kind !== "source") return undefined
    const source = found.source
    if (source.kind === "derived") return source.outputs.get(column)
    if (!Object.hasOwn(source.table.columns, column)) return undefined
    const codec = source.table.columns[column]!._def.codec
    return codec === undefined ? undefined : { codec, table: source.name, column }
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
  options?: { readonly mariadb: boolean },
): ResultPlan {
  const planner = new Planner(tables, options?.mariadb === true)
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
      const nested = (query: SelectNode) => planner.select(query, ctes)
      const { sources } = planner.scopeOf(statementRefs(node), ctes, nested)
      // The builder names the table of a column two sources share, so a bare name is the target's
      // even next to a source the schema does not know.
      const { opaque } = planner.scopeOf([node.table], ctes, nested)
      outputs = planner.outputs(node.returning, { scopes: [{ sources, opaque }], ctes })
      break
    }
    case "merge": {
      if (node.returning.length === 0) return EMPTY
      const ctes = planner.ctesOf(node)
      const scope = planner.scopeOf([node.target], ctes, (query) => planner.select(query, ctes))
      outputs = planner.outputs(node.returning, { scopes: [scope], ctes })
      break
    }
    default:
      return EMPTY
  }
  const columns: { key: string; decode: (value: unknown) => unknown }[] = []
  let bigint = false
  const guarded = options?.mariadb === true && hasCutAggregate(node)
  const cut = (kind: Out["aggregate"]): string[] =>
    [...outputs].filter(([, tag]) => tag.aggregate === kind).map(([key]) => key)
  for (const [key, tag] of outputs) {
    if (tag.codec.name.startsWith("bigint")) bigint = true
    // takeAggregates() has parsed this one; a JSON string would be parsed twice.
    if (tag.aggregate === "json" && tag.codec === jsonTextCodec) continue
    const decode = decoderOf(tag, dialect)
    if (decode !== undefined) columns.push({ key, decode })
  }
  if (guarded) return { columns, bigint, aggregates: cut("json"), texts: cut("text") }
  return columns.length === 0 && !bigint ? EMPTY : { columns, bigint }
}

function assertWhole(value: string, packet: number, kind: "json" | "text", key: string): void {
  if (value.length * 3 >= packet - 8 && utf8Length(value) >= packet - 8) {
    throw new ResultDecodeError({
      codec: kind,
      reason: `the ${kind === "json" ? "JSON" : "STRING_AGG"} aggregate reached max_allowed_packet (${packet} bytes), where MariaDB cuts it; aggregate fewer rows or raise max_allowed_packet`,
      column: key,
    })
  }
}

function takeAggregates(
  row: Row,
  aggregates: readonly string[],
  texts: readonly string[] = [],
): void {
  const packet = Number(row[PACKET_COLUMN])
  delete row[PACKET_COLUMN]
  for (const key of texts) {
    const value = row[key]
    if (typeof value === "string") assertWhole(value, packet, "text", key)
  }
  for (const key of aggregates) {
    const value = row[key]
    if (typeof value !== "string") continue
    assertWhole(value, packet, "json", key)
    try {
      row[key] = parseJsonText(value)
    } catch (error) {
      throw new ResultDecodeError({
        codec: "json",
        reason: "the text is not valid JSON",
        column: key,
        cause: error,
      })
    }
  }
}

/** Decodes the rows in place and returns them. @internal */
export function applyResultPlan(plan: ResultPlan, rows: Row[]): Row[] {
  const { columns, aggregates, texts } = plan
  if (aggregates !== undefined) for (const row of rows) takeAggregates(row, aggregates, texts)
  if (columns.length === 0) return rows
  for (const row of rows) {
    for (const column of columns) {
      const value = row[column.key]
      if (value !== null && value !== undefined) row[column.key] = column.decode(value)
    }
  }
  return rows
}
