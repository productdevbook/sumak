import type {
  CTENode,
  ExpressionNode,
  FunctionCallNode,
  JsonFromNode,
  JsonShape,
  SelectNode,
  SetOperation,
  TableFunctionNode,
  ValuesClauseNode,
} from "../ast/nodes.ts"
import { outputName } from "../ast/output-name.ts"
import { InvalidQueryError, ResultDecodeError } from "../errors.ts"
import {
  anyNumericCodec,
  arrayCodec,
  averageCodec,
  bigintCodec,
  bigintNumberCodec,
  booleanResultCodec,
  countCodec,
  elementCodecOf,
  exactTotalCodec,
  jsonResultCodec,
  measureCodec,
  numberCodec,
  roundedCodec,
  sumCodecOf,
  timestampCodec,
  totalCodec,
} from "../schema/codec.ts"
import type { Codec } from "../schema/codec.ts"
import type { ColumnDef } from "../schema/column.ts"
import type { SQLDialect } from "../types.ts"
import { arrayElementOf } from "../utils/array-element.ts"
import { hasJsonAggregate, isTextAggregateName } from "../utils/json-aggregate.ts"
import { parseJsonText } from "../utils/json-text.ts"
import { functionResult } from "./function-results.ts"
import { columnShape, computedShape } from "./json-shape.ts"
import { addedColumns } from "./map-names.ts"
import type { CodecTables } from "./param-codecs.ts"
import { resolveColumn, scopeOf } from "./scope-resolve.ts"
import type { Scope as ScopeOf } from "./scope-resolve.ts"

/** What is known of one output of a query: the schema column or the function behind it. */
export interface OutputTag {
  readonly codec: Codec | undefined
  /** The type of its values, when it comes from a schema column. */
  readonly def: Pick<ColumnDef, "dataType" | "dialectTypes" | "codec" | "arrayDims"> | undefined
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

const ARITHMETIC: ReadonlySet<string> = new Set(["+", "-", "*", "/", "%"])

const TRUTH: ReadonlySet<string> = new Set([
  "=",
  "!=",
  "<>",
  "<",
  "<=",
  ">",
  ">=",
  "AND",
  "OR",
  "LIKE",
  "NOT LIKE",
  "ILIKE",
  "NOT ILIKE",
  "IS DISTINCT FROM",
  "IS NOT DISTINCT FROM",
  "@>",
  "<@",
  "&&",
])

const NUMBER_TYPE =
  /^(?:(?:tiny|small|medium|big)?(?:int|serial)|integer|int\d|float\d?|real|double|numeric|decimal|dec|money|smallmoney)\b/i

const WHOLE_TYPE = /^(?:(?:tiny|small|medium|big)?(?:int|serial)|integer|int\d)\b/i

/** The codecs whose application value is a string, so a string next to one needs no other codec. */
const TEXT_CODECS: ReadonlySet<string> = new Set(["numeric", "date", "time", "uuid"])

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
    } catch {
      throw new ResultDecodeError({ codec: "json", reason: "the text is not valid JSON" })
    }
  },
}

/** What sort of value a tag stands for: values of two sorts have no codec in common. */
function sortOf(tag: OutputTag): string {
  const name = tag.codec?.name
  if (name === undefined) {
    return tag.def !== undefined && NUMBER_TYPE.test(tag.def.dataType) ? "number" : "plain"
  }
  if (/^(?:bigint|numeric|number|count)(?::|$)/.test(name)) return "number"
  return name.startsWith("timestamp") ? "timestamp" : name
}

/**
 * The tag of a number that is one of several. `whole`: those without a codec are whole numbers. A
 * codec that would refuse or round one of the others gives way to one that holds them all.
 */
function numberTag(tags: readonly OutputTag[], first: OutputTag, whole: boolean): OutputTag {
  const codecs = new Set(tags.flatMap((tag) => tag.codec ?? []))
  const names = new Set([...codecs].map((codec) => codec.name))
  const strict = names.has("bigint") || names.has("bigint:number") || names.has("count")
  if (names.has("numeric")) {
    const types = new Set(tags.map((tag) => tag.def?.dataType))
    const alike = codecs.size === 1 || (names.size === 1 && types.size === 1)
    if (codecs.has(averageCodec)) {
      return { ...computed(first.column, averageCodec), def: { dataType: "numeric" } }
    }
    if (alike && whole) return first
    return {
      ...computed(first.column, anyNumericCodec),
      def: { dataType: "numeric", codec: anyNumericCodec },
    }
  }
  if (codecs.size === 1 && (whole || !strict)) return first
  const integers =
    whole && [...names].every((name) => name === "count" || name.startsWith("bigint"))
  if (names.has("bigint") || names.has("bigint:number")) {
    if (!integers) return computed(first.column, exactTotalCodec)
    const codec = names.has("bigint") ? bigintCodec : bigintNumberCodec
    return tags.find((tag) => tag.codec === codec) ?? computed(first.column, codec)
  }
  return computed(first.column, numberCodec)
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

  /** What is known of a value used in a statement whose frame is `frame`. */
  of(expr: ExpressionNode, frame: Frame): OutputTag | undefined {
    return this.#tagOf(expr, frame, "")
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
      case "function_call":
        return this.#callTag(expr, frame, key)
      case "window_function":
        return this.#callTag(expr.fn, frame, key)
      case "case": {
        const results = expr.whens.map((when) => when.result)
        return this.#sharedTag(
          expr.else_ === undefined ? results : [...results, expr.else_],
          frame,
          key,
        )
      }
      case "array_expr":
        return this.#arrayTag(this.#sharedTag(expr.elements, frame, key), key)
      case "date_interval":
        return computed(key, timestampCodec)
      case "binary_op":
        if (ARITHMETIC.has(expr.op)) return computed(key, numberCodec)
        return TRUTH.has(expr.op.toUpperCase()) ? computed(key, booleanResultCodec) : undefined
      case "unary_op":
        if (expr.op === "-") return computed(key, numberCodec)
        return expr.op.toUpperCase() === "NOT" ? computed(key, booleanResultCodec) : undefined
      case "between":
      case "in":
      case "is_null":
      case "is_json":
      case "exists":
      case "full_text_search":
        return computed(key, booleanResultCodec)
      case "param":
      case "literal":
        return this.#valueTag(expr.value, key)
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

  #valueTag(value: unknown, key: string): OutputTag | undefined {
    if (typeof value === "boolean") return computed(key, booleanResultCodec)
    if (typeof value === "bigint") return computed(key, bigintCodec)
    if (value instanceof Date) return computed(key, timestampCodec)
    const kind = arrayElementOf(value)?.kind
    if (kind === undefined || kind === "other") return undefined
    return computed(key, arrayCodec(kind === "bigint" ? bigintCodec : numberCodec, 1))
  }

  #callTag(call: FunctionCallNode, frame: Frame, key: string): OutputTag | undefined {
    if (this.#mariadb && isTextAggregateName(call.name)) return computed(key, undefined, "text")
    const [first] = call.args
    if (call.rules !== undefined) {
      const { result } = call.rules
      if (typeof result === "object") return computed(key, result)
      const tag = first && this.#tagOf(first, frame, key)
      if (result === "argument") return tag
      return computed(key, tag?.codec && result(tag.codec))
    }
    switch (functionResult(call)) {
      case "count":
        return computed(key, countCodec)
      case "number":
        return computed(key, numberCodec)
      case "rounded":
        return computed(key, roundedCodec)
      case "sum":
        return call.byName ? computed(key, measureCodec) : this.#sumTag(first, frame, key)
      case "average":
        return call.byName ? computed(key, measureCodec) : this.#averageTag(first, frame, key)
      case "boolean":
        return computed(key, booleanResultCodec)
      case "timestamp":
        return computed(key, timestampCodec)
      case "json":
        return computed(key, jsonResultCodec, hasJsonAggregate(call) ? "json" : undefined)
      case "argument":
        return first === undefined ? undefined : this.#tagOf(first, frame, key)
      case "arguments": {
        const offset = /^(?:LAG|LEAD)$/i.test(call.name)
        const values = offset ? call.args.filter((_, i) => i !== 1) : call.args
        const own = first === undefined ? undefined : this.#tagOf(first, frame, key)
        const coalesce = /^COALESCE$/i.test(call.name)
        if (coalesce && own?.aggregate !== undefined) return own
        const shared = this.#sharedTag(values, frame, key)
        return shared ?? (coalesce || own?.codec === undefined ? own : undefined)
      }
      case "array":
        return this.#arrayTag(first && this.#tagOf(first, frame, key), key)
      case "arrayArgument": {
        const array = call.args[call.name.toUpperCase() === "ARRAY_PREPEND" ? 1 : 0]
        return array && this.#tagOf(array, frame, key)
      }
      case "element":
        return first && this.#elementTag(first, frame, key)
      default:
        return undefined
    }
  }

  #sumTag(value: ExpressionNode | undefined, frame: Frame, key: string): OutputTag {
    const tag = value && this.#tagOf(value, frame, key)
    const def = tag?.def
    if (def !== undefined && tag?.codec !== undefined) {
      return { ...computed(key, sumCodecOf(tag.codec)), def }
    }
    if (tag?.codec === bigintCodec) return computed(key, bigintCodec)
    return computed(key, value && this.#isWhole(value, frame) ? exactTotalCodec : totalCodec)
  }

  /** The average of whole numbers is rounded by nature, so a `bigint` column has a number. */
  #averageTag(value: ExpressionNode | undefined, frame: Frame, key: string): OutputTag {
    const tag = value && this.#tagOf(value, frame, key)
    const { codec, def } = tag ?? {}
    if (def === undefined || codec === undefined) return computed(key, measureCodec)
    if (/^bigint(?::|$)|^numeric:|^number$/.test(codec.name)) return computed(key, measureCodec)
    return { ...computed(key, codec.name === "numeric" ? averageCodec : codec), def }
  }

  /** True when a value is a whole number for sure, so a double beyond 2^53 was one that got rounded. */
  #isWhole(expr: ExpressionNode, frame: Frame): boolean {
    switch (expr.type) {
      case "column_ref": {
        const def = this.#columnOf(expr.table, expr.column, frame)?.def
        return def !== undefined && WHOLE_TYPE.test(def.dataType)
      }
      case "param":
      case "literal":
        return Number.isInteger(expr.value)
      case "binary_op":
        return (
          /^[-+*%]$/.test(expr.op) &&
          this.#isWhole(expr.left, frame) &&
          this.#isWhole(expr.right, frame)
        )
      case "unary_op":
        return expr.op === "-" && this.#isWhole(expr.operand, frame)
      case "function_call":
        return functionResult(expr) === "count"
      default:
        return false
    }
  }

  /** The tag of a value that is one of `values`; `undefined` when they do not decode alike. */
  #sharedTag(values: readonly ExpressionNode[], frame: Frame, key: string): OutputTag | undefined {
    const tags: OutputTag[] = []
    const sorts = new Set<string>()
    let text = false
    let whole = true
    for (const value of values) {
      const tag = this.#tagOf(value, frame, key)
      if (tag !== undefined) {
        tags.push(tag)
        sorts.add(sortOf(tag))
        if (tag.codec === undefined) whole &&= this.#isWhole(value, frame)
      } else if (value.type !== "param" && value.type !== "literal") return undefined
      else if (typeof value.value === "number") {
        sorts.add("number")
        whole &&= this.#isWhole(value, frame)
      } else if (typeof value.value === "string") text = true
    }
    const coded = tags.filter((t) => t.codec !== undefined)
    const tag = coded.find((t) => t.def !== undefined) ?? coded[0] ?? tags[0]
    if (sorts.size > 1 || tag === undefined) return undefined
    if (tags.length > 1 && tags.some((t) => t.nested !== undefined)) return undefined
    if (tag.codec === undefined) return tag
    if (text && !TEXT_CODECS.has(tag.codec.name)) return undefined
    if (sorts.has("number")) return numberTag(coded, tag, whole)
    // SQL Server prints a condition as 1 or 0, which is no longer a bit next to a bit column.
    return tag.codec.name === "boolean" ? { ...tag, codec: booleanResultCodec } : tag
  }

  #arrayTag(element: OutputTag | undefined, key: string): OutputTag {
    if (element?.def === undefined) return computed(key, arrayCodec(element?.codec, 1) as Codec)
    const type = element.def.dialectTypes?.[this.#dialect] ?? element.def.dataType
    const codec = arrayCodec(element.codec, 1, type) as Codec
    return { ...computed(key, codec), def: { dataType: `${type}[]`, codec } }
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
