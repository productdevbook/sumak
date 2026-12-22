import { injectedBy } from "../ast/injected.ts"
import type {
  ASTNode,
  AliasedExprNode,
  ArrayExprNode,
  BetweenNode,
  BinaryOpNode,
  CTENode,
  CaseNode,
  CastNode,
  CollateNode,
  ColumnRefNode,
  DateIntervalNode,
  DeleteNode,
  ExistsNode,
  ExpressionNode,
  FrameSpec,
  FunctionCallNode,
  GroupingExprNode,
  InNode,
  InsertNode,
  IsJsonNode,
  IsNullNode,
  JoinNode,
  JsonAccessNode,
  LiteralNode,
  MergeNode,
  MergeWhenMatched,
  MergeWhenNotMatched,
  MergeWhenNotMatchedBySource,
  NamedWindow,
  OnConflictNode,
  OrderByNode,
  ParamNode,
  RawNode,
  SelectNode,
  SetOperation,
  StarNode,
  SubqueryNode,
  TableRefNode,
  TemporalClause,
  TupleNode,
  UnaryOpNode,
  UpdateNode,
  WindowFunctionNode,
} from "../ast/nodes.ts"
import { isPlaceholder } from "../builder/compiled.ts"
import { LateValue } from "../plugin/late-bound.ts"
import type { Codec } from "../schema/codec.ts"
import { Bound } from "../utils/bind.ts"

/**
 * The structure of a statement as a list of plain values, and the parameters whose values the list
 * leaves out.
 */
export interface StatementKey {
  readonly tokens: readonly unknown[]
  /** Equal for equal tokens. */
  readonly hash: number
  readonly params: readonly ParamNode[]
}

/** A longer key costs more to look up than the caches it would save. */
const MOST_TOKENS = 2048
const MOST_TEXT = 8192

/** Every field of a node is read or refused below; one that is added does not type-check here. */
type Reads<N, K extends keyof N> = [Exclude<keyof N, K>] extends [never]
  ? true
  : `not in the key: ${Exclude<keyof N, K> & string}`
type All<T extends readonly true[]> = T

export type Covered = All<
  [
    Reads<
      SelectNode,
      | "type"
      | "distinct"
      | "distinctOn"
      | "columns"
      | "from"
      | "joins"
      | "where"
      | "groupBy"
      | "having"
      | "orderBy"
      | "limit"
      | "withTies"
      | "offset"
      | "ctes"
      | "setOp"
      | "lock"
      | "windows"
      | "flags"
      | "softDeleteMode"
      | "crossTenantReason"
      | "label"
      | "options"
      | "guard"
    >,
    Reads<
      InsertNode,
      | "type"
      | "insertMode"
      | "table"
      | "columns"
      | "values"
      | "returning"
      | "onConflict"
      | "onDuplicateKeyUpdate"
      | "ctes"
      | "source"
      | "defaultValues"
      | "unnest"
      | "overriding"
      | "flags"
      | "label"
    >,
    Reads<
      UpdateNode,
      | "type"
      | "table"
      | "set"
      | "where"
      | "returning"
      | "from"
      | "joins"
      | "ctes"
      | "orderBy"
      | "limit"
      | "primaryKey"
      | "flags"
      | "softDeleteMode"
      | "allRows"
      | "label"
    >,
    Reads<
      DeleteNode,
      | "type"
      | "table"
      | "where"
      | "returning"
      | "ctes"
      | "using"
      | "joins"
      | "orderBy"
      | "limit"
      | "primaryKey"
      | "flags"
      | "allRows"
      | "label"
    >,
    Reads<
      MergeNode,
      | "type"
      | "target"
      | "source"
      | "sourceAlias"
      | "on"
      | "whens"
      | "returning"
      | "ctes"
      | "flags"
      | "label"
    >,
    Reads<MergeWhenMatched, "type" | "condition" | "action" | "set">,
    Reads<MergeWhenNotMatched, "type" | "condition" | "columns" | "values">,
    Reads<MergeWhenNotMatchedBySource, "type" | "condition" | "action" | "set">,
    Reads<
      CTENode,
      "name" | "query" | "recursive" | "materialized" | "columns" | "search" | "cycle"
    >,
    Reads<SetOperation, "op" | "query" | "left">,
    Reads<OnConflictNode, "columns" | "constraint" | "targetWhere" | "action" | "where" | "keys">,
    Reads<NamedWindow, "name" | "partitionBy" | "orderBy" | "frame" | "baseName">,
    Reads<
      WindowFunctionNode,
      "type" | "fn" | "partitionBy" | "orderBy" | "frame" | "alias" | "windowName"
    >,
    Reads<Extract<TemporalClause, { kind: "as_of" }>, "kind" | "timestamp">,
    Reads<Exclude<TemporalClause, { kind: "as_of" | "all" }>, "kind" | "start" | "end">,
    Reads<Extract<TemporalClause, { kind: "all" }>, "kind">,
    Reads<IsJsonNode, "type" | "expr" | "kind" | "negated">,
    Reads<CollateNode, "type" | "expr" | "collation">,
    Reads<JsonAccessNode, "type" | "expr" | "path" | "operator" | "alias">,
    Reads<ArrayExprNode, "type" | "elements">,
    Reads<TupleNode, "type" | "elements">,
    Reads<GroupingExprNode, "type" | "kind" | "sets">,
    Reads<DateIntervalNode, "type" | "expr" | "amount" | "unit" | "alias">,
    Reads<
      TableRefNode,
      "type" | "name" | "alias" | "schema" | "catalog" | "temporal" | "sample" | "hints"
    >,
    Reads<SubqueryNode, "type" | "query" | "alias" | "columnAliases">,
    Reads<JoinNode, "type" | "joinType" | "table" | "on" | "lateral">,
    Reads<OrderByNode, "expr" | "direction" | "nulls">,
    Reads<
      ParamNode,
      | "type"
      | "index"
      | "value"
      | "codec"
      | "column"
      | "paramType"
      | "visible"
      | "castType"
      | "affinity"
      | "repeat"
    >,
    Reads<ColumnRefNode, "type" | "table" | "column" | "alias" | "element">,
    Reads<LiteralNode, "type" | "value">,
    Reads<BinaryOpNode, "type" | "op" | "left" | "right" | "escape">,
    Reads<UnaryOpNode, "type" | "op" | "operand" | "position">,
    Reads<BetweenNode, "type" | "expr" | "low" | "high" | "negated" | "symmetric">,
    Reads<InNode, "type" | "expr" | "values" | "negated" | "arrayType">,
    Reads<IsNullNode, "type" | "expr" | "negated">,
    Reads<ExistsNode, "type" | "query" | "negated">,
    Reads<StarNode, "type" | "table">,
    Reads<AliasedExprNode, "type" | "expr" | "alias">,
    Reads<CaseNode, "type" | "operand" | "whens" | "else_">,
    Reads<CastNode, "type" | "expr" | "dataType" | "exact">,
    Reads<RawNode, "type" | "sql" | "params" | "label" | "exprs" | "repeat">,
    Reads<
      FunctionCallNode,
      | "type"
      | "name"
      | "args"
      | "distinct"
      | "filter"
      | "orderBy"
      | "withinGroup"
      | "returningType"
      | "extractField"
      | "isPositionCall"
      | "isOverlayCall"
      | "helper"
      | "byName"
      | "ignoreNulls"
      | "rules"
      | "alias"
    >,
  ]
>

const INT64 = 2n ** 63n

const TEXT = 1
const INT32 = 2
const WHOLE = 3
const FRACTION = 4
const BOOLEAN = 5
const BIGINT = 6
const NULL = 7
const DATE = 8
const BYTES = 9
const OBJECT = 10
const WIDE_BIGINT = 11
/** An integer that is not safe. */
const UNSAFE = 12

/**
 * What the text of a statement and the decoding of its rows may depend on in a bound value; 0 for a
 * value they may depend on in more ways.
 */
export function kindOf(value: unknown): number {
  switch (typeof value) {
    case "string":
      return TEXT
    case "number":
      if (!Number.isInteger(value)) return Number.isFinite(value) ? FRACTION : 0
      if (!Number.isSafeInteger(value)) return UNSAFE
      return value >= -2147483648 && value <= 2147483647 ? INT32 : WHOLE
    case "boolean":
      return BOOLEAN
    case "bigint":
      return value >= -INT64 && value < INT64 ? BIGINT : WIDE_BIGINT
    case "object":
      if (value === null) return NULL
      if (value instanceof Date) return DATE
      if (value instanceof Uint8Array) return BYTES
      return value instanceof Bound || value instanceof LateValue || isPlaceholder(value)
        ? 0
        : OBJECT
    default:
      return 0
  }
}

/** What a part of the key begins with. 0 stands for a part that is not there. */
const SELECT = 1
const INSERT = 2
const UPDATE = 3
const DELETE = 4
const TABLE = 5
const SUBQUERY = 6
const COLUMN = 7
const LITERAL = 8
const STAR = 9
const ALIASED = 10
const CALL = 11
const IN = 12
const IS_NULL = 13
const BETWEEN = 14
const UNARY = 15
const EXISTS = 16
const CASE = 17
const CAST = 18
const DEFAULT = 19
const BINARY = 20
const TABLE_WITH = 21
const MERGE = 22
const WINDOW = 23
const COLLATE = 24
const IS_JSON = 25
const JSON_ACCESS = 26
const ARRAY = 27
const TUPLE = 28
const GROUPING = 29
const INTERVAL = 30
/** Data that is no node: a lock, a hint, a frame. */
const LIST = 31
const RECORD = 32
/** A parameter is its kind over one of these; over the second its codec, column and cast follow. */
const PARAM = 40
const TYPED_PARAM = 60

/** Whether two parameters after each other differ in their value only. */
function alike(a: ParamNode, b: ParamNode, kind: number): boolean {
  return (
    a.codec === b.codec &&
    a.column === b.column &&
    a.castType === b.castType &&
    kindOf(b.value) === kind &&
    b.paramType === undefined &&
    b.affinity === undefined &&
    b.visible === undefined &&
    b.repeat === undefined
  )
}

/** What a row of an INSERT holds for a column it leaves out. */
function isDefault(node: ExpressionNode): boolean {
  return (
    node.type === "raw" &&
    node.sql === "DEFAULT" &&
    node.params.length === 0 &&
    node.exprs === undefined &&
    node.repeat === undefined
  )
}

/**
 * Writes a node so that two nodes with the same tokens differ in the values of their parameters
 * only: which part comes next follows from the tokens before it, so no part can pass for another.
 * The tokens are written into one array that every key uses again.
 */
export class KeyWriter {
  readonly #tokens: unknown[] = []
  #length = 0
  #hash = 0
  #text = 0
  #params: ParamNode[] = []
  /** The statement has a part this class does not write. */
  #refused = false

  /**
   * Writes the key of a statement whose columns lose the qualifier `alias` before it is printed;
   * `false` for one with a part that is not covered.
   */
  write(node: ASTNode, alias?: string): boolean {
    this.#length = 0
    this.#hash = 0
    this.#text = 0
    this.#params = []
    this.#refused = false
    this.#name(alias)
    this.#statement(node)
    const written = !this.#full()
    if (!written) this.#params = []
    if (this.#tokens.length > MOST_TOKENS) this.#tokens.length = MOST_TOKENS
    return written
  }

  get hash(): number {
    return this.#hash & 0x3fffffff
  }

  /** Whether the key written last has these tokens. */
  is(tokens: readonly unknown[]): boolean {
    const length = this.#length
    if (tokens.length !== length) return false
    const own = this.#tokens
    for (let i = 0; i < length; i++) if (own[i] !== tokens[i]) return false
    return true
  }

  /** The parameters of the key written last, which the writer lets go of. */
  take(): readonly ParamNode[] {
    const params = this.#params
    this.#params = []
    return params
  }

  tokens(): readonly unknown[] {
    return this.#tokens.slice(0, this.#length)
  }

  #refuse(): void {
    this.#refused = true
  }

  /** Whether there is no use in writing on. */
  #full(): boolean {
    if (this.#length > MOST_TOKENS || this.#text > MOST_TEXT) this.#refused = true
    return this.#refused
  }

  #push(token: unknown, hash: number): void {
    this.#tokens[this.#length++] = token
    this.#hash = (Math.imul(this.#hash, 31) + hash) | 0
  }

  #int(value: number): void {
    this.#push(value, value)
  }

  #name(name: string | undefined): void {
    if (typeof name !== "string") {
      if (name !== undefined) this.#refused = true
      this.#push(undefined, 7)
      return
    }
    const { length } = name
    let hash = length
    for (let i = length - 1, step = 1 + (length >> 4); i >= 0; i -= step) {
      hash = (Math.imul(hash, 31) + name.charCodeAt(i)) | 0
    }
    this.#text += length
    this.#push(name, hash)
  }

  #names(list: readonly string[]): void {
    this.#int(list.length)
    for (const name of list) this.#name(name)
  }

  #statement(node: ASTNode): void {
    switch (node.type) {
      case "select":
        return this.#select(node)
      case "insert":
        return this.#insert(node)
      case "update":
        return this.#update(node)
      case "delete":
        return this.#delete(node)
      case "merge":
        return this.#merge(node)
      default:
        return this.#refuse()
    }
  }

  #select(node: SelectNode): void {
    if (node.distinctOn !== undefined || node.guard !== undefined) return this.#refuse()
    const { from, joins, where, groupBy, having, orderBy, limit, offset, label } = node
    let has = node.distinct ? 1 : 0
    if (from !== undefined) has |= 2
    if (joins.length > 0) has |= 4
    if (where !== undefined) has |= 8
    if (groupBy.length > 0) has |= 16
    if (having !== undefined) has |= 32
    if (orderBy.length > 0) has |= 64
    if (limit !== undefined) has |= 128
    if (offset !== undefined) has |= 256
    if (label !== undefined) has |= 512
    if (node.withTies) has |= 1024
    if (node.ctes.length > 0) has |= 2048
    if (node.setOp !== undefined) has |= 4096
    if (node.lock !== undefined) has |= 8192
    if (node.windows !== undefined) has |= 16_384
    if (node.flags !== undefined) has |= 32_768
    if (node.softDeleteMode !== undefined) has |= 65_536
    if (node.crossTenantReason !== undefined) has |= 131_072
    if (node.options !== undefined) has |= 262_144
    this.#int(SELECT)
    this.#int(has)
    this.#list(node.columns)
    if (from !== undefined) this.#source(from)
    if (joins.length > 0) this.#joins(joins)
    if (where !== undefined) this.#expression(where)
    if (groupBy.length > 0) this.#list(groupBy)
    if (having !== undefined) this.#expression(having)
    if (orderBy.length > 0) this.#orders(orderBy)
    if (limit !== undefined) this.#expression(limit)
    if (offset !== undefined) this.#expression(offset)
    if (label !== undefined) this.#name(label)
    if (has >= 2048) this.#selectExtras(node)
  }

  #selectExtras(node: SelectNode): void {
    const { ctes, setOp, lock, windows, flags, softDeleteMode, crossTenantReason, options } = node
    if (ctes.length > 0) this.#ctes(ctes)
    if (setOp !== undefined) this.#setOperations(node, setOp)
    if (lock !== undefined) this.#data(lock)
    if (windows !== undefined) this.#windows(windows)
    if (flags !== undefined) this.#int(flags)
    if (softDeleteMode !== undefined) this.#name(softDeleteMode)
    if (crossTenantReason !== undefined) this.#name(crossTenantReason)
    if (options !== undefined) this.#data(options)
  }

  #ctes(ctes: readonly CTENode[]): void {
    this.#int(ctes.length)
    for (const { name, query, recursive, materialized, columns, search, cycle } of ctes) {
      this.#name(name)
      this.#int((recursive ? 1 : 0) | (materialized === undefined ? 0 : materialized ? 2 : 4))
      if (columns === undefined) this.#int(-1)
      else this.#names(columns)
      this.#data(search)
      this.#data(cycle)
      this.#select(query)
      if (this.#full()) return
    }
  }

  #setOperations(node: SelectNode, last: SetOperation): void {
    // The printer compares the values of WITH queries that operands define under one name.
    if (node.ctes.length > 0) return this.#refuse()
    for (let step: SetOperation | undefined = last; step !== undefined; step = step.left) {
      if (step.query.ctes.length > 0) return this.#refuse()
      this.#name(step.op)
      this.#int(step.left === undefined ? 0 : 1)
      this.#select(step.query)
      if (this.#full()) return
    }
  }

  #windows(windows: readonly NamedWindow[]): void {
    this.#int(windows.length)
    for (const window of windows) {
      this.#name(window.name)
      this.#name(window.baseName)
      this.#windowOf(window)
      if (this.#full()) return
    }
  }

  #windowOf(window: {
    readonly partitionBy: readonly ExpressionNode[]
    readonly orderBy: readonly OrderByNode[]
    readonly frame?: FrameSpec | undefined
  }): void {
    this.#list(window.partitionBy)
    this.#orders(window.orderBy)
    this.#data(window.frame)
  }

  /** Plain data as it is; anything that is not keeps the statement out. */
  #data(value: unknown): void {
    if (value === undefined) return this.#int(0)
    if (typeof value !== "object" || value === null) {
      return this.#literal(value as LiteralNode["value"])
    }
    if (Array.isArray(value)) {
      this.#int(LIST)
      this.#int(value.length)
      for (const item of value) {
        this.#data(item)
        if (this.#full()) return
      }
      return
    }
    const prototype: unknown = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return this.#refuse()
    const keys = Object.keys(value)
    this.#int(RECORD)
    this.#int(keys.length)
    for (const name of keys) {
      this.#name(name)
      this.#data((value as Readonly<Record<string, unknown>>)[name])
      if (this.#full()) return
    }
  }

  #insert(node: InsertNode): void {
    if (node.unnest !== undefined) return this.#refuse()
    const { onConflict, onDuplicateKeyUpdate, ctes, source, overriding, flags } = node
    let has = node.defaultValues ? 1 : 0
    if (onConflict !== undefined) has |= 2
    if (onDuplicateKeyUpdate !== undefined) has |= 4
    if (ctes.length > 0) has |= 8
    if (source !== undefined) has |= 16
    if (overriding !== undefined) has |= 32
    if (flags !== undefined) has |= 64
    this.#int(INSERT)
    this.#int(has)
    this.#name(node.insertMode)
    this.#name(node.label)
    this.#table(node.table)
    this.#names(node.columns)
    this.#rows(node.values)
    this.#list(node.returning)
    if (onConflict !== undefined) this.#conflict(onConflict)
    if (onDuplicateKeyUpdate !== undefined) this.#assignments(onDuplicateKeyUpdate)
    if (ctes.length > 0) this.#ctes(ctes)
    if (source !== undefined) this.#select(source)
    if (overriding !== undefined) this.#name(overriding)
    if (flags !== undefined) this.#int(flags)
  }

  #conflict({ columns, constraint, targetWhere, action, where, keys }: OnConflictNode): void {
    this.#names(columns)
    this.#name(constraint)
    this.#optional(targetWhere)
    if (action === "nothing") this.#int(-1)
    else this.#assignments(action.set)
    this.#optional(where)
    this.#data(keys)
  }

  #assignments(set: readonly { column: string; value: ExpressionNode }[]): void {
    this.#int(set.length)
    for (const { column, value } of set) {
      this.#name(column)
      this.#expression(value)
      if (this.#full()) return
    }
  }

  #merge(node: MergeNode): void {
    this.#int(MERGE)
    this.#name(node.label)
    this.#int(node.flags ?? -1)
    this.#table(node.target)
    this.#source(node.source)
    this.#name(node.sourceAlias)
    this.#expression(node.on)
    this.#int(node.whens.length)
    for (const when of node.whens) {
      this.#name(when.type)
      this.#optional(when.condition)
      if (when.type === "not_matched") {
        this.#names(when.columns)
        this.#list(when.values)
      } else {
        this.#name(when.action)
        if (when.set === undefined) this.#int(-1)
        else this.#assignments(when.set)
      }
      if (this.#full()) return
    }
    this.#list(node.returning)
    this.#ctes(node.ctes)
  }

  /** Rows of the same kinds are written once, with their number. */
  #rows(rows: readonly ExpressionNode[][]): void {
    this.#int(rows.length)
    let last: readonly ExpressionNode[] | undefined
    let count = 0
    for (const row of rows) {
      if (last !== undefined) {
        if (this.#repeats(last, row)) {
          count++
          continue
        }
        this.#int(count)
        if (this.#full()) return
      }
      this.#list(row)
      last = row
      count = 1
    }
    if (last !== undefined) this.#int(count)
  }

  /** Whether `row` has the tokens of the row before it; its parameters are taken then. */
  #repeats(last: readonly ExpressionNode[], row: readonly ExpressionNode[]): boolean {
    if (row.length !== last.length) return false
    const params = this.#params
    const taken = params.length
    for (let i = 0; i < row.length; i++) {
      const cell = row[i]!
      const above = last[i]!
      if (cell.type === "param" && above.type === "param") {
        if (alike(above, cell, kindOf(above.value))) {
          params.push(cell)
          continue
        }
      } else if (cell === above && isDefault(cell)) continue
      params.length = taken
      return false
    }
    return true
  }

  #update(node: UpdateNode): void {
    if (!isAuthored(node.where)) return this.#refuse()
    this.#int(UPDATE)
    this.#int(node.allRows ? 1 : 0)
    this.#name(node.label)
    this.#table(node.table)
    this.#int(node.flags ?? -1)
    this.#name(node.softDeleteMode)
    this.#ctes(node.ctes)
    this.#assignments(node.set)
    this.#optionalSource(node.from)
    this.#joins(node.joins)
    this.#optional(node.where)
    this.#limited(node)
    this.#list(node.returning)
  }

  #delete(node: DeleteNode): void {
    if (!isAuthored(node.where)) return this.#refuse()
    this.#int(DELETE)
    this.#int(node.allRows ? 1 : 0)
    this.#name(node.label)
    this.#table(node.table)
    this.#int(node.flags ?? -1)
    this.#ctes(node.ctes)
    this.#optionalSource(node.using)
    this.#joins(node.joins)
    this.#optional(node.where)
    this.#limited(node)
    this.#list(node.returning)
  }

  #limited({ orderBy, limit, primaryKey }: UpdateNode | DeleteNode): void {
    this.#int((orderBy === undefined ? 0 : 1) | (primaryKey === undefined ? 0 : 2))
    if (orderBy !== undefined) this.#orders(orderBy)
    if (primaryKey !== undefined) this.#names(primaryKey)
    this.#optional(limit)
  }

  #table(ref: TableRefNode): void {
    const { temporal, sample, hints } = ref
    const plain = temporal === undefined && sample === undefined && hints === undefined
    this.#int(plain ? TABLE : TABLE_WITH)
    this.#name(ref.name)
    this.#name(ref.alias)
    this.#name(ref.schema)
    this.#name(ref.catalog)
    if (plain) return
    if (temporal === undefined) this.#int(0)
    else this.#temporal(temporal)
    this.#data(sample)
    this.#data(hints)
  }

  #temporal(clause: TemporalClause): void {
    this.#name(clause.kind)
    switch (clause.kind) {
      case "all":
        return
      case "as_of":
        return this.#expression(clause.timestamp)
      default:
        this.#expression(clause.start)
        this.#expression(clause.end)
    }
  }

  #source(source: NonNullable<SelectNode["from"]>): void {
    if (source.type === "table_ref") this.#table(source)
    else if (source.type === "subquery") this.#subquery(source)
    else this.#refuse()
  }

  #optionalSource(source: SelectNode["from"]): void {
    if (source === undefined) this.#int(0)
    else this.#source(source)
  }

  #subquery(node: SubqueryNode): void {
    this.#int(SUBQUERY)
    this.#name(node.alias)
    if (node.columnAliases === undefined) this.#int(-1)
    else this.#names(node.columnAliases)
    this.#select(node.query)
  }

  #joins(joins: readonly JoinNode[]): void {
    this.#int(joins.length)
    for (const { joinType, lateral, table, on } of joins) {
      this.#name(joinType)
      this.#int(lateral ? 1 : 0)
      this.#source(table)
      this.#optional(on)
      if (this.#full()) return
    }
  }

  #orders(terms: readonly OrderByNode[]): void {
    this.#int(terms.length)
    for (const { expr, direction, nulls } of terms) {
      this.#name(direction)
      this.#name(nulls)
      this.#expression(expr)
      if (this.#full()) return
    }
  }

  #optional(expr: ExpressionNode | undefined): void {
    if (expr === undefined) this.#int(0)
    else this.#expression(expr)
  }

  /** After a parameter stands how many like it follow each other. */
  #list(items: readonly ExpressionNode[]): void {
    const { length } = items
    this.#int(length)
    for (let i = 0; i < length;) {
      const item = items[i]!
      if (item.type !== "param") {
        this.#expression(item)
        i++
      } else {
        const kind = this.#param(item)
        const first = i++
        for (; i < length; i++) {
          const next = items[i]!
          if (next.type !== "param" || !alike(item, next, kind)) break
          this.#params.push(next)
        }
        this.#int(i - first)
      }
      if (this.#full()) return
    }
  }

  #param(node: ParamNode): number {
    const { value, codec, column, castType } = node
    const kind = kindOf(value)
    if (
      kind === 0 ||
      node.paramType !== undefined ||
      node.affinity !== undefined ||
      node.visible !== undefined ||
      node.repeat !== undefined
    ) {
      this.#refuse()
    }
    this.#params.push(node)
    if (codec === undefined && column === undefined && castType === undefined) {
      this.#int(PARAM + kind)
      return kind
    }
    this.#int(TYPED_PARAM + kind)
    this.#codec(codec)
    this.#name(column)
    this.#name(castType)
    return kind
  }

  /** The codec itself: two of them may have one name. */
  #codec(codec: Codec | undefined): void {
    this.#push(codec, codec === undefined ? 7 : 11)
  }

  #call(node: FunctionCallNode): void {
    if (node.rules !== undefined) return this.#refuse()
    const { filter, orderBy, withinGroup } = node
    let has = node.distinct ? 1 : 0
    if (filter !== undefined) has |= 2
    if (orderBy !== undefined) has |= 4
    if (withinGroup !== undefined) has |= 8
    if (node.returningType !== undefined) has |= 16
    if (node.extractField !== undefined) has |= 32
    if (node.isPositionCall) has |= 64
    if (node.isOverlayCall) has |= 128
    if (node.helper !== undefined) has |= 256
    if (node.byName) has |= 512
    if (node.ignoreNulls) has |= 1024
    this.#int(CALL)
    this.#int(has)
    this.#name(node.name)
    this.#name(node.alias)
    this.#list(node.args)
    if (filter !== undefined) this.#expression(filter)
    if (orderBy !== undefined) this.#orders(orderBy)
    if (withinGroup !== undefined) this.#orders(withinGroup)
    if (node.returningType !== undefined) this.#name(node.returningType)
    if (node.extractField !== undefined) this.#name(node.extractField)
    if (node.helper !== undefined) this.#name(node.helper)
  }

  #in(node: InNode): void {
    if (node.arrayType !== undefined) return this.#refuse()
    const list = Array.isArray(node.values)
    this.#int(IN)
    this.#int((node.negated ? 1 : 0) | (list ? 2 : 0))
    this.#expression(node.expr)
    if (list) this.#list(node.values as ExpressionNode[])
    else this.#select(node.values as SelectNode)
  }

  #case(node: CaseNode): void {
    this.#int(CASE)
    this.#optional(node.operand)
    this.#int(node.whens.length)
    for (const { condition, result } of node.whens) {
      this.#expression(condition)
      this.#expression(result)
      if (this.#full()) return
    }
    this.#optional(node.else_)
  }

  #literal(value: LiteralNode["value"]): void {
    if (typeof value === "string") {
      this.#int(LITERAL)
      this.#name(value)
    } else if (typeof value === "number") {
      if (Number.isNaN(value)) return this.#refuse()
      // -0 === 0, and the two print apart.
      this.#int(Object.is(value, -0) ? -LITERAL : LITERAL)
      this.#int(value)
    } else if (typeof value === "boolean") {
      this.#int(LITERAL)
      this.#push(value, value ? 5 : 3)
    } else if (value === null) {
      this.#int(LITERAL)
      this.#push(null, 2)
    } else this.#refuse()
  }

  #expression(node: ExpressionNode): void {
    let expr: ExpressionNode = node
    // The left side of a chain of conditions is one level deeper for each of them.
    while (expr.type === "binary_op") {
      this.#int(BINARY)
      this.#name(expr.op)
      this.#name(expr.escape)
      this.#expression(expr.right)
      if (this.#full()) return
      expr = expr.left
    }
    this.#operand(expr)
  }

  #operand(node: Exclude<ExpressionNode, BinaryOpNode>): void {
    switch (node.type) {
      case "param":
        this.#param(node)
        return
      case "column_ref":
        this.#int(COLUMN)
        this.#name(node.table)
        this.#name(node.column)
        this.#name(node.alias)
        this.#name(node.element)
        return
      case "literal":
        return this.#literal(node.value)
      case "star":
        this.#int(STAR)
        this.#name(node.table)
        return
      case "aliased_expr":
        this.#int(ALIASED)
        this.#name(node.alias)
        return this.#expression(node.expr)
      case "function_call":
        return this.#call(node)
      case "in":
        return this.#in(node)
      case "is_null":
        this.#int(IS_NULL)
        this.#int(node.negated ? 1 : 0)
        return this.#expression(node.expr)
      case "between":
        this.#int(BETWEEN)
        this.#int((node.negated ? 1 : 0) | (node.symmetric ? 2 : 0))
        this.#expression(node.expr)
        this.#expression(node.low)
        return this.#expression(node.high)
      case "unary_op":
        this.#int(UNARY)
        this.#name(node.op)
        this.#name(node.position)
        return this.#expression(node.operand)
      case "exists":
        this.#int(EXISTS)
        this.#int(node.negated ? 1 : 0)
        return this.#select(node.query)
      case "subquery":
        return this.#subquery(node)
      case "case":
        return this.#case(node)
      case "cast":
        this.#int(CAST)
        this.#name(node.dataType)
        this.#name(node.exact)
        return this.#expression(node.expr)
      case "raw":
        if (!isDefault(node)) return this.#refuse()
        return this.#int(DEFAULT)
      case "window_function":
        this.#int(WINDOW)
        this.#name(node.alias)
        this.#name(node.windowName)
        this.#call(node.fn)
        return this.#windowOf(node)
      case "collate":
        this.#int(COLLATE)
        this.#name(node.collation)
        return this.#expression(node.expr)
      case "is_json":
        this.#int(IS_JSON)
        this.#int(node.negated ? 1 : 0)
        this.#name(node.kind)
        return this.#expression(node.expr)
      case "json_access":
        this.#int(JSON_ACCESS)
        this.#name(node.operator)
        this.#name(node.path)
        this.#name(node.alias)
        return this.#expression(node.expr)
      case "array_expr":
        this.#int(ARRAY)
        return this.#list(node.elements)
      case "tuple":
        this.#int(TUPLE)
        return this.#list(node.elements)
      case "grouping":
        this.#int(GROUPING)
        this.#name(node.kind)
        this.#int(node.sets.length)
        for (const set of node.sets) this.#list(set)
        return
      case "date_interval":
        this.#int(INTERVAL)
        this.#literal(node.amount)
        this.#name(node.unit)
        this.#name(node.alias)
        return this.#expression(node.expr)
      default:
        return this.#refuse()
    }
  }
}

/** Whether no plugin put a condition here: the check for statements on every row counts those out. */
function isAuthored(where: ExpressionNode | undefined): boolean {
  const stack = where === undefined ? [] : [where]
  while (stack.length > 0) {
    const node = stack.pop()!
    if (injectedBy(node) !== undefined) return false
    if (node.type === "binary_op" && (node.op === "AND" || node.op === "OR")) {
      stack.push(node.left, node.right)
    }
  }
  return true
}

/**
 * The key of a statement: two statements with the same tokens print the same text on one instance,
 * and their rows decode alike. `undefined` for a statement with a part that is not covered.
 */
export function statementKey(node: ASTNode, alias?: string): StatementKey | undefined {
  const writer = new KeyWriter()
  if (!writer.write(node, alias)) return undefined
  return { tokens: writer.tokens(), hash: writer.hash, params: writer.take() }
}
