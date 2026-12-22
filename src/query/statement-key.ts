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

/** The structure of a statement as text, and the parameters whose values the text leaves out. */
export interface StatementKey {
  readonly text: string
  readonly params: readonly ParamNode[]
}

/** A longer key costs more to look up than the caches it would save. */
const LONGEST = 8192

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

/**
 * What the text of a statement and the decoding of its rows may depend on in a bound value;
 * `undefined` for a value they may depend on in more ways.
 */
function kindOf(value: unknown): string | undefined {
  switch (typeof value) {
    case "string":
      return "?s"
    case "number":
      if (!Number.isFinite(value)) return undefined
      if (!Number.isInteger(value)) return "?f"
      if (!Number.isSafeInteger(value)) return "?F"
      return value >= -2147483648 && value <= 2147483647 ? "?i" : "?I"
    case "boolean":
      return "?b"
    case "bigint":
      return value >= -INT64 && value < INT64 ? "?n" : "?N"
    case "object":
      if (value === null) return "?0"
      if (value instanceof Date) return "?d"
      if (value instanceof Uint8Array) return "?u"
      if (value instanceof Bound || value instanceof LateValue || isPlaceholder(value)) {
        return undefined
      }
      return "?o"
    default:
      return undefined
  }
}

const codecs = new WeakMap<Codec, number>()
let numbered = 0

/** Two codecs may have one name, so each is written as a number of its own. */
function codecId(codec: Codec): number {
  let id = codecs.get(codec)
  if (id === undefined) {
    id = ++numbered
    codecs.set(codec, id)
  }
  return id
}

/** Text of any content, with its length in front so that it cannot run into what follows. */
function named(text: string | undefined): string {
  return text === undefined ? "-" : `${text.length}:${text}`
}

/**
 * Writes a node so that two nodes with the same text differ in the values of their parameters
 * only: each part starts with a mark of its own, and lists and names with their length.
 */
class Writer {
  readonly params: ParamNode[] = []
  /** The statement has a part this class does not write. */
  refused = false

  #refuse(): string {
    this.refused = true
    return ""
  }

  statement(node: ASTNode): string {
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

  #select(node: SelectNode): string {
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
    return `S${node.distinct ? 1 : 0}${named(node.label)}${this.#list(node.columns)}${this.#source(node.from)}${this.#joins(node.joins)}${this.#optional(node.where)}${this.#list(node.groupBy)}${this.#optional(node.having)}${this.#orders(node.orderBy)}${this.#optional(node.limit)}${this.#optional(node.offset)}`
  }

  #insert(node: InsertNode): string {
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
    return `I${named(node.insertMode)}${node.defaultValues ? 1 : 0}${named(node.label)}${this.#table(node.table)}${names(node.columns)}${this.#rows(node.values)}${this.#list(node.returning)}`
  }

  /** Rows of the same kinds are written once, with their number. */
  #rows(rows: readonly ExpressionNode[][]): string {
    let out = `${rows.length}r`
    let last: string | undefined
    let count = 0
    for (const row of rows) {
      const text = this.#list(row)
      if (text === last) count++
      else {
        if (last !== undefined) out += `${count}x${last}`
        if (this.refused || out.length > LONGEST) return this.#refuse()
        last = text
        count = 1
      }
    }
    return last === undefined ? out : `${out}${count}x${last}`
  }

  #update(node: UpdateNode): string {
    if (
      node.ctes.length > 0 ||
      node.flags !== undefined ||
      node.softDeleteMode !== undefined ||
      !isAuthored(node.where)
    ) {
      return this.#refuse()
    }
    let set = `${node.set.length}(`
    for (const { column, value } of node.set) set += named(column) + this.#expression(value)
    return `U${node.allRows ? 1 : 0}${named(node.label)}${this.#table(node.table)}${set}${this.#source(node.from)}${this.#joins(node.joins)}${this.#optional(node.where)}${this.#orders(node.orderBy)}${this.#optional(node.limit)}${names(node.primaryKey)}${this.#list(node.returning)}`
  }

  #delete(node: DeleteNode): string {
    if (node.ctes.length > 0 || node.flags !== undefined || !isAuthored(node.where)) {
      return this.#refuse()
    }
    return `D${node.allRows ? 1 : 0}${named(node.label)}${this.#table(node.table)}${this.#source(node.using)}${this.#joins(node.joins)}${this.#optional(node.where)}${this.#orders(node.orderBy)}${this.#optional(node.limit)}${names(node.primaryKey)}${this.#list(node.returning)}`
  }

  #table(ref: TableRefNode): string {
    if (ref.temporal !== undefined || ref.sample !== undefined || ref.hints !== undefined) {
      return this.#refuse()
    }
    return `t${named(ref.name)}${named(ref.alias)}${named(ref.schema)}${named(ref.catalog)}`
  }

  #source(source: SelectNode["from"]): string {
    if (source === undefined) return "-"
    if (source.type === "table_ref") return this.#table(source)
    return source.type === "subquery" ? this.#subquery(source) : this.#refuse()
  }

  #subquery(node: SubqueryNode): string {
    return `q${named(node.alias)}${names(node.columnAliases)}${this.#select(node.query)}`
  }

  #joins(joins: readonly JoinNode[]): string {
    let out = `${joins.length}(`
    for (const { joinType, lateral, table, on } of joins) {
      out += `${named(joinType)}${lateral ? 1 : 0}${this.#source(table)}${this.#optional(on)}`
    }
    return out
  }

  #orders(terms: readonly OrderByNode[] | undefined): string {
    if (terms === undefined) return "-"
    let out = `${terms.length}(`
    for (const { expr, direction, nulls } of terms) {
      out += `${named(direction)}${named(nulls)}${this.#expression(expr)}`
    }
    return out
  }

  #optional(expr: ExpressionNode | undefined): string {
    return expr === undefined ? "-" : this.#expression(expr)
  }

  /** Parameters of one kind in a row are written once, with their number. */
  #list(items: readonly ExpressionNode[]): string {
    let out = `${items.length}(`
    let last: string | undefined
    let count = 0
    for (const item of items) {
      const text = this.#expression(item)
      if (text === last && item.type === "param") {
        count++
        continue
      }
      if (last !== undefined) out += `${count}x${last}`
      if (this.refused || out.length > LONGEST) return this.#refuse()
      last = text
      count = 1
    }
    return last === undefined ? out : `${out}${count}x${last}`
  }

  #param(node: ParamNode): string {
    const kind = kindOf(node.value)
    if (
      kind === undefined ||
      node.paramType !== undefined ||
      node.affinity !== undefined ||
      node.visible !== undefined ||
      node.repeat !== undefined
    ) {
      return this.#refuse()
    }
    this.params.push(node)
    const { codec, column, castType } = node
    if (codec === undefined && column === undefined && castType === undefined) return kind
    return `${kind}&${codec === undefined ? 0 : codecId(codec)};${named(column)}${named(castType)}`
  }

  #call(node: FunctionCallNode): string {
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
    return `f${node.distinct ? 1 : 0}${named(node.name)}${named(node.alias)}${this.#list(node.args)}`
  }

  #in(node: InNode): string {
    if (node.arrayType !== undefined) return this.#refuse()
    const values = Array.isArray(node.values) ? this.#list(node.values) : this.#select(node.values)
    return `i${node.negated ? 1 : 0}${this.#expression(node.expr)}${values}`
  }

  #case(node: CaseNode): string {
    let out = `w${this.#optional(node.operand)}${node.whens.length}(`
    for (const { condition, result } of node.whens) {
      out += this.#expression(condition) + this.#expression(result)
    }
    return out + this.#optional(node.else_)
  }

  #expression(node: ExpressionNode): string {
    let expr: ExpressionNode = node
    let out = ""
    // The left side of a chain of conditions is one level deeper for each of them.
    while (expr.type === "binary_op") {
      out += `b${named(expr.op)}${named(expr.escape)}${this.#expression(expr.right)}`
      if (this.refused || out.length > LONGEST) return this.#refuse()
      expr = expr.left
    }
    return out + this.#operand(expr)
  }

  #operand(node: Exclude<ExpressionNode, BinaryOpNode>): string {
    switch (node.type) {
      case "param":
        return this.#param(node)
      case "column_ref":
        if (node.element !== undefined) return this.#refuse()
        return `c${named(node.table)}${named(node.column)}${named(node.alias)}`
      case "literal":
        return literal(node.value) ?? this.#refuse()
      case "star":
        return `s${named(node.table)}`
      case "aliased_expr":
        return `a${named(node.alias)}${this.#expression(node.expr)}`
      case "function_call":
        return this.#call(node)
      case "in":
        return this.#in(node)
      case "is_null":
        return `n${node.negated ? 1 : 0}${this.#expression(node.expr)}`
      case "between":
        return `e${node.negated ? 1 : 0}${node.symmetric ? 1 : 0}${this.#expression(node.expr)}${this.#expression(node.low)}${this.#expression(node.high)}`
      case "unary_op":
        return `u${named(node.op)}${named(node.position)}${this.#expression(node.operand)}`
      case "exists":
        return `x${node.negated ? 1 : 0}${this.#select(node.query)}`
      case "subquery":
        return this.#subquery(node)
      case "case":
        return this.#case(node)
      case "cast":
        if (node.exact !== undefined) return this.#refuse()
        return `k${named(node.dataType)}${this.#expression(node.expr)}`
      case "raw":
        // What a row of an INSERT holds for a column it leaves out; other SQL text is not written.
        return node.sql === "DEFAULT" &&
          node.params.length === 0 &&
          node.exprs === undefined &&
          node.repeat === undefined
          ? "d"
          : this.#refuse()
      default:
        return this.#refuse()
    }
  }
}

function names(list: readonly string[] | undefined): string {
  if (list === undefined) return "-"
  let out = `${list.length}(`
  for (const name of list) out += named(name)
  return out
}

/** `undefined` for a value a hand-built node holds against its type. */
function literal(value: LiteralNode["value"]): string | undefined {
  switch (typeof value) {
    case "string":
      return `l${named(value)}`
    case "number":
      return `l#${Object.is(value, -0) ? "-0" : value};`
    case "boolean":
      return value ? "lt" : "lf"
    default:
      return value === null ? "l0" : undefined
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
 * The key of a statement: two statements with the same key print the same text on one instance,
 * and their rows decode alike. `undefined` for a statement with a part that is not covered.
 */
export function statementKey(node: ASTNode): StatementKey | undefined {
  const writer = new Writer()
  const text = writer.statement(node)
  if (writer.refused || text.length > LONGEST) return undefined
  return { text, params: writer.params }
}
