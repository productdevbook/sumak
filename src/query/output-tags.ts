import type {
  CTENode,
  ExpressionNode,
  JsonFromNode,
  JsonShape,
  SelectNode,
  SetOperation,
  TableFunctionNode,
  ValuesClauseNode,
} from "../ast/nodes.ts"
import { InvalidQueryError, ResultDecodeError } from "../errors.ts"
import {
  bigintCodec,
  countCodec,
  elementCodecOf,
  jsonResultCodec,
  measureCodec,
} from "../schema/codec.ts"
import type { Codec } from "../schema/codec.ts"
import type { ColumnDef } from "../schema/column.ts"
import type { SQLDialect } from "../types.ts"
import { arrayElementOf } from "../utils/array-element.ts"
import { hasJsonAggregate, isTextAggregateName } from "../utils/json-aggregate.ts"
import { parseJsonText } from "../utils/json-text.ts"
import { columnShape, computedShape } from "./json-shape.ts"
import { addedColumns, outputName } from "./map-names.ts"
import type { CodecTables } from "./param-codecs.ts"
import { resolveColumn, scopeOf } from "./scope-resolve.ts"
import type { Scope as ScopeOf } from "./scope-resolve.ts"

/** What is known of one output of a query: the schema column or the function behind it. */
export interface OutputTag {
  readonly codec: Codec | undefined
  /** The type of its values, when it comes from a schema column. */
  readonly def: Pick<ColumnDef, "dataType" | "dialectTypes" | "codec"> | undefined
  readonly table: string | undefined
  readonly column: string
  readonly nested: NestedOutput | undefined
  /** The value is, or is made from, an aggregate of this kind that the server may cut. */
  readonly aggregate: "json" | "text" | undefined
}

/** A `json_from` output. */
export interface NestedOutput {
  readonly kind: JsonFromNode["kind"]
  readonly query: SelectNode
  readonly outputs: readonly JsonColumn[]
}

export interface JsonColumn {
  readonly name: string
  readonly shape: JsonShape
  readonly tag: OutputTag
}

interface Outputs {
  readonly tags: ReadonlyMap<string, OutputTag>
  /** False when a column of the query has a name the schema cannot tell. */
  readonly known: boolean
}

type Ctes = ReadonlyMap<string, Outputs>
type Scope = ScopeOf<CodecTables[string], Outputs>

/** What a select list can see: the CTEs, and the scopes from the outermost in. */
export interface Frame {
  readonly ctes: Ctes
  readonly scopes: readonly Scope[]
}

export const NO_FRAME: Frame = Object.freeze({ ctes: new Map(), scopes: Object.freeze([]) })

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

const STAR: readonly ExpressionNode[] = [Object.freeze({ type: "star" })]

const computed = (
  column: string,
  codec?: Codec,
  aggregate?: OutputTag["aggregate"],
): OutputTag => ({
  codec,
  def: undefined,
  table: undefined,
  column,
  nested: undefined,
  aggregate,
})

/** MariaDB sends the JSON of `JSON_TABLE` as text the driver does not parse. */
export const jsonTextCodec: Codec<unknown> = {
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

/** The output of a set operation, when another operand holds an aggregate that may be cut. */
function withAggregateOf(tag: OutputTag | undefined, operand: OutputTag): OutputTag {
  return { ...(tag ?? operand), aggregate: tag?.aggregate ?? operand.aggregate }
}

const refuse = (reason: string): never => {
  throw new InvalidQueryError(`a query inside jsonArrayFrom() or jsonObjectFrom() ${reason}`)
}

export function removesDuplicates(op: SetOperation | undefined): boolean {
  return op !== undefined && (!op.op.endsWith(" ALL") || removesDuplicates(op.left))
}

/** Resolves the outputs of a query to schema columns, through aliases, joins, derived tables and CTEs. */
export class OutputTags {
  readonly #tables: CodecTables
  readonly #dialect: SQLDialect
  readonly #mariadb: boolean

  /** `mariadb`: the server may cut an aggregate, so every operand is searched for one. */
  constructor(tables: CodecTables, dialect: SQLDialect, mariadb = false) {
    this.#tables = tables
    this.#dialect = dialect
    this.#mariadb = mariadb
  }

  /** The frame a statement's own expressions are resolved in. */
  frame(
    node: { readonly ctes: readonly CTENode[] },
    refs: Parameters<typeof scopeOf>[0],
    outer: Frame,
  ): Frame {
    let { ctes } = outer
    if (node.ctes.length > 0) {
      const own = new Map(ctes)
      for (const cte of node.ctes) {
        const { tags, known } = this.select(cte.query, { ctes: own, scopes: [] })
        const added = addedColumns(cte).map((name) => [name, addedTag(cte, name)] as const)
        own.set(cte.name, { tags: added.length === 0 ? tags : new Map([...tags, ...added]), known })
      }
      ctes = own
    }
    const scope = scopeOf(
      refs,
      this.#tables,
      ctes,
      (query) => this.select(query, { ctes, scopes: [] }),
      valuesOutputs,
      (source, left) => this.#functionOutputs(source, { ctes, scopes: [...outer.scopes, left] }),
    )
    return { ctes, scopes: [...outer.scopes, scope] }
  }

  #functionOutputs(source: TableFunctionNode, frame: Frame): Outputs {
    const tags = new Map(source.columns.map((name) => [name, computed(name)]))
    const [first] = source.columns as [string, ...string[]]
    const tag = (name: string, codec: Codec): void => void tags.set(name, computed(name, codec))
    switch (source.fn) {
      case "generate_series":
        tag(first, measureCodec)
        break
      case "json_elements":
        if (source.element === "json") tag(first, this.#mariadb ? jsonTextCodec : jsonResultCodec)
        else if (source.element !== "text") tag(first, measureCodec)
        break
      case "json_entries":
        tag("value", jsonResultCodec)
        break
      case "unnest":
        tags.set(first, this.#elementTag(source.args[0]!, frame, first))
        if (source.ordinality === true) tag(source.columns[1]!, countCodec)
        break
      case "string_split":
        break
    }
    return { tags, known: true }
  }

  #elementTag(array: ExpressionNode, frame: Frame, name: string): OutputTag {
    if (array.type === "param") {
      const kind = arrayElementOf(array.value)?.kind
      return computed(
        name,
        kind === "number" ? measureCodec : kind === "bigint" ? bigintCodec : undefined,
      )
    }
    const tag = this.#tagOf(array, frame, name)
    const codec = tag?.codec === undefined ? undefined : elementCodecOf(tag.codec)
    if (tag?.def === undefined) return computed(name, codec)
    const dataType = (tag.def.dialectTypes?.[this.#dialect] ?? tag.def.dataType).replaceAll(
      "[]",
      "",
    )
    return {
      ...computed(name, codec),
      def: { dataType, ...(codec === undefined ? {} : { codec }) },
    }
  }

  select(node: SelectNode, outer: Frame): Outputs {
    const frame = this.frame(node, [node.from, ...node.joins.map((j) => j.table)], outer)
    const own = this.outputs(node.columns.length === 0 ? STAR : node.columns, frame)
    const operands = this.#operandsToCheck(node)
    if (operands.length === 0) return own
    const tags = new Map(own.tags)
    for (const query of operands) {
      for (const [key, tag] of this.select(query, { ctes: frame.ctes, scopes: outer.scopes })
        .tags) {
        if (tag.aggregate !== undefined) tags.set(key, withAggregateOf(tags.get(key), tag))
      }
    }
    return { tags, known: own.known }
  }

  /** The other operands of a set operation: one may hold a cut aggregate where the first has none. */
  #operandsToCheck(node: SelectNode): SelectNode[] {
    const operands: SelectNode[] = []
    if (!this.#mariadb) return operands
    for (let op = node.setOp; op !== undefined; op = op.left) operands.push(op.query)
    return operands
  }

  /** A one-column subquery used as a value decodes like that column. */
  #scalar(query: SelectNode, outer: Frame, key: string): OutputTag | undefined {
    const [only, ...rest] = query.columns
    if (only === undefined || rest.length > 0) return undefined
    const frame = this.frame(query, [query.from, ...query.joins.map((j) => j.table)], outer)
    let tag: OutputTag | undefined
    if (only.type === "star") {
      const { tags, known } = this.outputs(query.columns, frame)
      if (known && tags.size === 1) [tag] = tags.values()
    } else tag = this.#tagOf(only, frame, key)
    for (const operand of this.#operandsToCheck(query)) {
      const other = this.#scalar(operand, { ctes: frame.ctes, scopes: outer.scopes }, key)
      if (other?.aggregate !== undefined) tag = withAggregateOf(tag, other)
    }
    return tag
  }

  outputs(columns: readonly ExpressionNode[], frame: Frame): Outputs {
    const tags = new Map<string, OutputTag>()
    let known = true
    for (const expr of columns) {
      if (expr.type === "star") {
        const expanded = this.#expand(expr.table, frame)
        if (!expanded.known) known = false
        for (const [, name, tag] of expanded.columns) tags.set(name, tag)
        continue
      }
      const name = outputName(expr)
      if (name === undefined) known = false
      else tags.set(name, this.#tagOf(expr, frame, name) ?? computed(name))
    }
    return { tags, known }
  }

  #expand(
    alias: string | undefined,
    frame: Frame,
  ): { columns: (readonly [source: string, name: string, tag: OutputTag])[]; known: boolean } {
    const scope = frame.scopes.at(-1)!
    const sources =
      alias === undefined
        ? [...scope.sources]
        : [...scope.sources].filter(([source]) => source === alias)
    const columns: (readonly [string, string, OutputTag])[] = []
    let known = alias === undefined ? !scope.opaque : sources.length > 0
    for (const [name, source] of sources) {
      if (source.kind === "derived") {
        if (!source.outputs.known) known = false
        for (const [key, tag] of source.outputs.tags) columns.push([name, key, tag])
        continue
      }
      for (const [key, column] of Object.entries(source.table.columns)) {
        columns.push([name, key, columnTag(column._def, source.name, key)])
      }
    }
    return { columns, known }
  }

  #tagOf(expr: ExpressionNode, frame: Frame, key: string): OutputTag | undefined {
    switch (expr.type) {
      case "column_ref":
        return this.#columnOf(expr.table, expr.column, frame)
      case "aliased_expr":
      case "collate":
        return this.#tagOf(expr.expr, frame, key)
      case "function_call": {
        const name = expr.name.toUpperCase()
        if (name === "COUNT") return computed(key, countCodec)
        if (name === "SUM" || name === "AVG" || name === "GENERATE_SERIES") {
          return computed(key, measureCodec)
        }
        if (
          JSON_FUNCTIONS.has(name) ||
          (expr.helper !== undefined && JSON_HELPERS.has(expr.helper))
        ) {
          return computed(key, jsonResultCodec, hasJsonAggregate(expr) ? "json" : undefined)
        }
        if (this.#mariadb && isTextAggregateName(name)) {
          return computed(key, undefined, "text")
        }
        if (KEEPS_ARGUMENT.has(name) && expr.args[0] !== undefined) {
          return this.#tagOf(expr.args[0], frame, key)
        }
        return undefined
      }
      case "json_access":
        return expr.operator === "->" || expr.operator === "#>"
          ? computed(key, jsonResultCodec)
          : undefined
      case "json_from": {
        const { outputs } = this.json(expr.query, frame)
        return {
          ...computed(key),
          nested: { kind: expr.kind, query: expr.query, outputs },
          aggregate: "json",
        }
      }
      case "subquery":
        return this.#scalar(expr.query, frame, key)
      default:
        return undefined
    }
  }

  #columnOf(table: string | undefined, column: string, frame: Frame): OutputTag | undefined {
    const found = resolveColumn(frame.scopes, table, column, (s, c) =>
      s.kind === "table" ? Object.hasOwn(s.table.columns, c) : s.outputs.tags.has(c),
    )
    if (found.kind !== "source") return undefined
    const source = found.source
    if (source.kind === "derived") return source.outputs.tags.get(column)
    if (!Object.hasOwn(source.table.columns, column)) return undefined
    return columnTag(source.table.columns[column]!._def, source.name, column)
  }

  /**
   * The select list of a `json_from` query with every `*` written out, and how each item goes into
   * the object. Throws for a query JSON objects cannot be made from.
   */
  json(
    query: SelectNode,
    outer: Frame,
  ): { readonly columns: readonly ExpressionNode[]; readonly outputs: readonly JsonColumn[] } {
    if (query.distinct || query.distinctOn !== undefined) {
      refuse("cannot use distinct() or distinctOn(): read them from a derived table with .as()")
    }
    if (query.setOp !== undefined) {
      refuse("cannot be a set operation: read it from a derived table with .as()")
    }
    const frame = this.frame(query, [query.from, ...query.joins.map((j) => j.table)], outer)
    const columns: ExpressionNode[] = []
    const outputs: JsonColumn[] = []
    const names = new Set<string>()
    const add = (expr: ExpressionNode, name: string, tag: OutputTag): void => {
      this.#checkName(name, names)
      columns.push(expr)
      outputs.push({ name, shape: this.#shapeOf(tag), tag })
    }
    for (const expr of query.columns.length === 0 ? STAR : query.columns) {
      if (expr.type === "star") {
        const expanded = this.#expand(expr.table, frame)
        if (!expanded.known)
          refuse("selects * from a source with unknown columns: list the columns")
        const several = frame.scopes.at(-1)!.sources.size > 1
        for (const [source, name, tag] of expanded.columns) {
          const ref: ExpressionNode = several
            ? { type: "column_ref", table: source, column: name }
            : { type: "column_ref", column: name }
          add(Object.freeze(ref), name, tag)
        }
        continue
      }
      const name = outputName(expr)
      if (name === undefined) return refuse("needs a name for every output: give each an alias")
      add(expr, name, this.#tagOf(expr, frame, name) ?? computed(name))
    }
    return { columns, outputs }
  }

  #checkName(name: string, seen: Set<string>): void {
    if (seen.has(name)) refuse(`selects "${name}" twice: a JSON object holds one of each name`)
    seen.add(name)
    if (name.startsWith("sumak_")) refuse(`cannot name an output "${name}": sumak_ is reserved`)
    if (this.#dialect === "mssql" && name.includes(".")) {
      refuse(`cannot name an output "${name}" on SQL Server: FOR JSON PATH nests at a dot`)
    }
    if (this.#dialect === "sqlite" && name.includes('"')) {
      refuse(`cannot name an output '${name}' on SQLite: a JSON path cannot hold a double quote`)
    }
  }

  #shapeOf(tag: OutputTag): JsonShape {
    if (tag.nested !== undefined) return "nested"
    if (tag.def === undefined) return computedShape(tag.codec)
    return (
      columnShape(tag.def, this.#dialect) ??
      refuse(`cannot select "${tag.column}": JSON has no form for an array of binary values`)
    )
  }
}

function columnTag(def: ColumnDef, table: string, column: string): OutputTag {
  return { codec: def.codec, def, table, column, nested: undefined, aggregate: undefined }
}

/** A column SEARCH or CYCLE adds: the mark of a cycle is a boolean, the others are records. */
function addedTag(cte: CTENode, name: string): OutputTag {
  return name === cte.cycle?.set
    ? computed(name)
    : { ...computed(name), def: { dataType: "record" } }
}

function valuesOutputs(clause: ValuesClauseNode): Outputs {
  return { tags: new Map(clause.columnAliases.map((name) => [name, computed(name)])), known: true }
}
