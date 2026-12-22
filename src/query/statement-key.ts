import { injectedBy } from "../ast/injected.ts"
import type {
  ASTNode,
  AliasedExprNode,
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
  StarNode,
  SubqueryNode,
  TableRefNode,
  UnaryOpNode,
  UpdateNode,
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
      default:
        return this.#refuse()
    }
  }

  #select(node: SelectNode): void {
    if (
      node.distinctOn !== undefined ||
      node.withTies === true ||
      node.ctes.length > 0 ||
      node.setOp !== undefined ||
      node.lock !== undefined ||
      node.windows !== undefined ||
      node.flags !== undefined ||
      node.softDeleteMode !== undefined ||
      node.crossTenantReason !== undefined ||
      node.options !== undefined ||
      node.guard !== undefined
    ) {
      return this.#refuse()
    }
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
  }

  #insert(node: InsertNode): void {
    if (
      node.onConflict !== undefined ||
      node.onDuplicateKeyUpdate !== undefined ||
      node.ctes.length > 0 ||
      node.source !== undefined ||
      node.unnest !== undefined ||
      node.overriding !== undefined ||
      node.flags !== undefined
    ) {
      return this.#refuse()
    }
    this.#int(INSERT)
    this.#int(node.defaultValues ? 1 : 0)
    this.#name(node.insertMode)
    this.#name(node.label)
    this.#table(node.table)
    this.#names(node.columns)
    this.#rows(node.values)
    this.#list(node.returning)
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
    if (
      node.ctes.length > 0 ||
      node.flags !== undefined ||
      node.softDeleteMode !== undefined ||
      !isAuthored(node.where)
    ) {
      return this.#refuse()
    }
    this.#int(UPDATE)
    this.#int(node.allRows ? 1 : 0)
    this.#name(node.label)
    this.#table(node.table)
    this.#int(node.set.length)
    for (const { column, value } of node.set) {
      this.#name(column)
      this.#expression(value)
      if (this.#full()) return
    }
    this.#optionalSource(node.from)
    this.#joins(node.joins)
    this.#optional(node.where)
    this.#limited(node)
    this.#list(node.returning)
  }

  #delete(node: DeleteNode): void {
    if (node.ctes.length > 0 || node.flags !== undefined || !isAuthored(node.where)) {
      return this.#refuse()
    }
    this.#int(DELETE)
    this.#int(node.allRows ? 1 : 0)
    this.#name(node.label)
    this.#table(node.table)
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
    if (ref.temporal !== undefined || ref.sample !== undefined || ref.hints !== undefined) {
      return this.#refuse()
    }
    this.#int(TABLE)
    this.#name(ref.name)
    this.#name(ref.alias)
    this.#name(ref.schema)
    this.#name(ref.catalog)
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
    if (
      node.filter !== undefined ||
      node.orderBy !== undefined ||
      node.withinGroup !== undefined ||
      node.returningType !== undefined ||
      node.extractField !== undefined ||
      node.isPositionCall === true ||
      node.isOverlayCall === true ||
      node.helper !== undefined ||
      node.byName === true ||
      node.ignoreNulls === true ||
      node.rules !== undefined
    ) {
      return this.#refuse()
    }
    this.#int(CALL)
    this.#int(node.distinct ? 1 : 0)
    this.#name(node.name)
    this.#name(node.alias)
    this.#list(node.args)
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
        if (node.element !== undefined) return this.#refuse()
        this.#int(COLUMN)
        this.#name(node.table)
        this.#name(node.column)
        this.#name(node.alias)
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
        if (node.exact !== undefined) return this.#refuse()
        this.#int(CAST)
        this.#name(node.dataType)
        return this.#expression(node.expr)
      case "raw":
        if (!isDefault(node)) return this.#refuse()
        return this.#int(DEFAULT)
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
