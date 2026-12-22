import { createSelectNode } from "../ast/nodes.ts"
import type {
  ArrayExprNode,
  BetweenNode,
  BinaryOpNode,
  CaseNode,
  CastNode,
  CTENode,
  DeleteNode,
  ExpressionNode,
  FunctionCallNode,
  FunctionHelper,
  InNode,
  InsertNode,
  MergeNode,
  ParamNode,
  RawNode,
  SelectNode,
  SetOperation,
  TableFunctionNode,
  UpdateNode,
} from "../ast/nodes.ts"
import { mapPreserve } from "../ast/walker.ts"
import { PG_REFUSED } from "../dialect/refused.ts"
import type { Dialect } from "../dialect/types.ts"
import { InvalidExpressionError, InvalidNodeError } from "../errors.ts"
import { LateValue } from "../plugin/late-bound.ts"
import { arrayParam, encodeParam } from "../schema/codec.ts"
import { arrayElementOf } from "../utils/array-element.ts"
import type { Bound } from "../utils/bind.ts"
import { quoteIdentifier } from "../utils/identifier.ts"
import { isInt32 } from "../utils/integer.ts"
import { validateDataType } from "../utils/security.ts"
import { LIMITED_ROWS, conjunction, isLimited, limitedKey, movedJoins } from "./dml-sources.ts"
import { MergingPrinter } from "./merging.ts"
import {
  VALUE_ARGS,
  exactValues,
  staysUntyped,
  typedTogether,
  valuesUnderCast,
} from "./pg-value-types.ts"
import { searchOf } from "./search.ts"
import { setOperations } from "./set-operation.ts"

const INT32 = 2 ** 31

/** The type PostgreSQL is told a bound output has: it reads an untyped one as text. */
function outputType(node: ParamNode): string | undefined {
  if (node.codec !== undefined || node.castType !== undefined) return undefined
  const { value } = node
  if (typeof value === "boolean") return "boolean"
  if (value instanceof Date) return "timestamptz"
  if (typeof value !== "number") return undefined
  return Number.isInteger(value) && value >= -INT32 && value < INT32 ? "int4" : "float8"
}

type ValueKind = "number" | "boolean" | "date" | "untyped" | "expression"

/** What a CASE result or a set operation output is made of; `undefined` for NULL, which fits any. */
function kindOf(node: ExpressionNode): ValueKind | undefined {
  if (node.type !== "param" && node.type !== "literal") return "expression"
  const { value } = node
  if (value === null) return undefined
  if (node.type === "param" && outputType(node) === undefined) return "untyped"
  if (typeof value === "number" || typeof value === "boolean") {
    return typeof value as "number" | "boolean"
  }
  return value instanceof Date ? "date" : "untyped"
}

/** The results of a CASE, with those of a CASE directly inside it. */
function resultsOf(node: CaseNode): ExpressionNode[] {
  const results = node.whens.map((w) => w.result)
  if (node.else_) results.push(node.else_)
  return results.flatMap((r) => (r.type === "case" ? resultsOf(r) : [r]))
}

/**
 * Whether the values of a CASE get their casts: only when each result is a value of one kind.
 * Beside a column PostgreSQL gives a value the column's type, and beside a string it must stay text.
 */
function castsResults(node: CaseNode, dates: boolean): boolean {
  const kinds = new Set(resultsOf(node).flatMap((r) => kindOf(r) ?? []))
  if (kinds.size !== 1 || kinds.has("untyped") || kinds.has("expression")) return false
  return dates || !kinds.has("date")
}

function outputOf(column: ExpressionNode): ExpressionNode {
  return column.type === "aliased_expr" ? column.expr : column
}

function armsOf(node: SelectNode): SelectNode[] {
  return [node, ...setOperations(node).flatMap((operation) => armsOf(operation.query))]
}

/**
 * The cast of a value in one output of a set operation, beside those of the other operands. Beside
 * an untyped value there is none. Beside an expression with a type of its own only a cast that
 * keeps that type is given: `float8` would round a `numeric` column and `timestamptz` would shift
 * a `timestamp` one.
 */
function castBeside(
  type: string | undefined,
  kinds: ReadonlySet<ValueKind | undefined>,
): string | undefined {
  if (type === undefined || kinds.has("untyped")) return undefined
  return type === "int4" || type === "boolean" || !kinds.has("expression") ? type : undefined
}

/** round() and trunc() calls whose `numeric` result is stored or summed, not returned. */
const EXACT = new WeakSet<ExpressionNode>()

/** A money column must not lose digits to `float8` on its way into a table or a sum. */
function exact(node: ExpressionNode): ExpressionNode {
  if (node.type === "aliased_expr") {
    const expr = exact(node.expr)
    return expr === node.expr ? node : { ...node, expr }
  }
  if (node.type !== "function_call" || (node.helper !== "round" && node.helper !== "trunc")) {
    return node
  }
  const copy = { ...node }
  EXACT.add(copy)
  return copy
}

function exactAll(values: ExpressionNode[]): ExpressionNode[] {
  return values.some((value) => exact(value) !== value) ? values.map(exact) : values
}

const storedValue = (node: ExpressionNode): ExpressionNode => exactValues(exact(node))

const storedRow = (values: ExpressionNode[]): ExpressionNode[] => mapPreserve(values, storedValue)

function exactSet<S extends { column: string; value: ExpressionNode }>(set: S[]): S[] {
  return set.map((s) => ({ ...s, value: storedValue(s.value) }))
}

/** GROUP BY, ORDER BY and DISTINCT ON have to repeat an output as it is printed. */
function exactSelect(node: SelectNode): SelectNode {
  const copy: SelectNode = { ...node }
  if (!node.groupBy.some((item) => item.type === "grouping")) {
    copy.columns = exactAll(node.columns)
    copy.groupBy = exactAll(node.groupBy)
    copy.orderBy = node.orderBy.map((term) => ({ ...term, expr: exact(term.expr) }))
    if (node.distinctOn) copy.distinctOn = exactAll(node.distinctOn)
  }
  if (node.setOp) copy.setOp = exactOperation(node.setOp)
  return copy
}

function exactOperation(op: SetOperation): SetOperation {
  const query = exactSelect(op.query)
  return op.left ? { ...op, query, left: exactOperation(op.left) } : { ...op, query }
}

const COMPARISONS: ReadonlySet<string> = new Set([
  "=",
  "!=",
  "<>",
  "<",
  "<=",
  ">",
  ">=",
  "IS DISTINCT FROM",
  "IS NOT DISTINCT FROM",
])

const NO_NODES: ReadonlySet<ExpressionNode> = new Set()

/** @internal */
export class PgPrinter extends MergingPrinter {
  constructor(dialect?: Dialect) {
    super("pg", dialect, PG_REFUSED)
  }

  #source: SelectNode | undefined
  #typedOutputs = true
  /** Outputs of a set operation that take their type from the other operands. */
  #untyped: ReadonlySet<ExpressionNode> = NO_NODES
  #recursive: WeakSet<SelectNode> | undefined
  #caseCasts: Map<CaseNode, boolean> | undefined

  get #casts(): Map<CaseNode, boolean> {
    return (this.#caseCasts ??= new Map())
  }

  protected override printParam(node: ParamNode): string {
    const slot = super.printParam(node)
    if (node.castType === undefined) return slot
    validateDataType(node.castType)
    return `${slot.startsWith("-") ? `(${slot})` : slot}::${node.castType}`
  }

  protected override printCTEs(ctes: CTENode[]): string {
    for (const cte of ctes) if (cte.recursive) (this.#recursive ??= new WeakSet()).add(cte.query)
    return super.printCTEs(ctes)
  }

  /** The select list of a plain INSERT ... SELECT takes its types from the target columns. */
  protected override printSelect(node: SelectNode): string {
    const outer = this.#typedOutputs
    const untyped = this.#untyped
    this.#typedOutputs = node !== this.#source || node.setOp !== undefined || node.distinct === true
    if (node.setOp !== undefined) this.#untyped = this.#openOutputs(node)
    try {
      return super.printSelect(node)
    } finally {
      this.#typedOutputs = outer
      this.#untyped = untyped
    }
  }

  /**
   * The outputs of a set operation that get no cast. The first operand of a recursive query keeps
   * its casts, because it gives the query its types.
   */
  #openOutputs(node: SelectNode): Set<ExpressionNode> {
    const found = new Set(this.#untyped)
    const arms = armsOf(node)
    const unknown = arms.some(
      (arm) => arm.columns.length === 0 || arm.columns.some((c) => outputOf(c).type === "star"),
    )
    for (const arm of this.#recursive?.has(node) ? arms.slice(1) : arms) {
      for (const [i, column] of arm.columns.entries()) {
        const output = outputOf(column)
        if (output.type !== "param" && output.type !== "case") continue
        const kinds = new Set(
          arms.flatMap((other) => {
            const beside = other.columns[i]
            if (beside === undefined) return ["expression" as const]
            const expr = outputOf(beside)
            return (expr.type === "case" ? resultsOf(expr) : [expr]).map(kindOf)
          }),
        )
        if (unknown) kinds.add("expression")
        const type = output.type === "param" ? outputType(output) : "timestamptz"
        const shifts = type === "timestamptz" && node === this.#source
        if (shifts || castBeside(type, kinds) === undefined) found.add(column)
      }
    }
    return found
  }

  protected override printOutput(node: ExpressionNode): string {
    if (!this.#typedOutputs || this.#untyped.has(node)) return super.printOutput(node)
    const expr = outputOf(node)
    if (expr.type === "case") this.#casts.set(expr, castsResults(expr, true))
    const castType = expr.type === "param" ? outputType(expr) : undefined
    if (expr.type !== "param" || castType === undefined) return super.printOutput(node)
    const typed: ParamNode = { ...expr, castType }
    return super.printOutput(node.type === "aliased_expr" ? { ...node, expr: typed } : typed)
  }

  /** Dates get their cast in an output only: written to a `timestamp` column it would shift them. */
  protected override printCase(node: CaseNode): string {
    if (!this.#casts.has(node)) this.#casts.set(node, castsResults(node, false))
    try {
      return super.printCase(node)
    } finally {
      this.#casts.delete(node)
    }
  }

  protected override printBranch(result: ExpressionNode, node: CaseNode): string {
    const casts = this.#casts.get(node) === true
    if (result.type === "case") this.#casts.set(result, casts)
    const castType = casts && result.type === "param" ? outputType(result) : undefined
    if (result.type !== "param" || castType === undefined) return super.printBranch(result, node)
    return this.printParam({ ...result, castType })
  }

  protected override printBinaryOp(node: BinaryOpNode): string {
    if (!COMPARISONS.has(node.op)) return super.printBinaryOp(node)
    const left = exactValues(node.left)
    const right = exactValues(node.right)
    const same = left === node.left && right === node.right
    return super.printBinaryOp(same ? node : { ...node, left, right })
  }

  protected override printBetween(node: BetweenNode): string {
    return super.printBetween({
      ...node,
      expr: exactValues(node.expr),
      low: exactValues(node.low),
      high: exactValues(node.high),
    })
  }

  protected override printCast(node: CastNode): string {
    if (node.exact !== undefined) return super.printCast(node)
    return super.printCast({ ...node, expr: valuesUnderCast(node.expr) })
  }

  protected override printIn(node: InNode): string {
    if (node.arrayType === undefined || !Array.isArray(node.values)) return super.printIn(node)
    const expr = this.printExpression(node.expr)
    const params = node.values as ParamNode[]
    const values = params.map((p, i) =>
      encodeParam(p.value, p.codec, this.dialect, this.params.length + i + 1, p.column),
    )
    const list = this.printParam({
      type: "param",
      index: 0,
      value: arrayParam(node.arrayType, values),
      castType: `${node.arrayType}[]`,
      visible: params.every((p) => p.visible === true),
      ...(params[0]?.repeat && { repeat: params[0].repeat }),
    })
    return node.negated ? `(${expr} <> ALL(${list}))` : `(${expr} = ANY(${list}))`
  }

  protected override printArrayExpr(node: ArrayExprNode): string {
    if (staysUntyped(node)) return super.printArrayExpr(node)
    return super.printArrayExpr({ ...node, elements: typedTogether(node.elements) })
  }

  protected override printDialectFunction(
    node: FunctionCallNode,
    upper: string,
  ): string | undefined {
    if ((upper === "SUM" || upper === "AVG") && !this.insideOver) {
      const args = exactAll(node.args)
      if (args !== node.args) return this.printCallBody({ ...node, args })
    }
    const typed = staysUntyped(node) ? undefined : VALUE_ARGS.get(upper)
    const args = typed?.(node.args) ?? node.args
    if (args !== node.args) return this.printCallBody({ ...node, args })
    return super.printDialectFunction(node, upper)
  }

  /**
   * The rows as one array per column, so the text does not depend on how many there are. The
   * columns that hold one expression follow the arrays in the select list.
   */
  protected override printUnnest(node: InsertNode): { columns: string[]; select: string } {
    const types = node.unnest?.types
    if (types === undefined) {
      throw new InvalidNodeError("An unnest insert needs the column types of a schema.")
    }
    const arrays: string[] = []
    const columns: string[] = []
    const constants: { column: string; sql: string }[] = []
    node.columns.forEach((column, i) => {
      const type = types[i]
      if (type === undefined) {
        constants.push({ column, sql: this.printExpression(node.values[0]![i]!) })
        return
      }
      validateDataType(type)
      const cells = node.values.map((row) => row[i] as ParamNode)
      const position = this.params.length + 1
      const read = (): Bound | string =>
        arrayParam(
          type,
          cells.map(({ value, codec, column: label }) =>
            this.coerceParam(
              value instanceof LateValue ? value.read() : value,
              position,
              codec,
              label,
            ),
          ),
        )
      const late = cells.some((cell) => cell.value instanceof LateValue)
      const slot = this.bindSlot(late ? new LateValue(read) : read())
      if (!this.inline && cells.every((cell) => cell.visible)) {
        this.markVisible()
      }
      arrays.push(`${slot}::${type}[]`)
      columns.push(column)
    })
    const list = ["*", ...constants.map((c) => c.sql)].join(", ")
    return {
      columns: [...columns, ...constants.map((c) => c.column)],
      select: `SELECT ${list} FROM unnest(${arrays.join(", ")})`,
    }
  }

  protected override printMerge(node: MergeNode): string {
    const whens = node.whens.map((when) => {
      if (when.type === "not_matched") return { ...when, values: storedRow(when.values) }
      return when.set ? { ...when, set: exactSet(when.set) } : when
    })
    return super.printMerge({ ...node, whens })
  }

  protected override printHelper(
    node: FunctionCallNode,
    helper: FunctionHelper,
  ): string | undefined {
    const args = node.args
    const cast = (arg: ExpressionNode, type: string): string =>
      `${this.printTight(valuesUnderCast(arg))}::${type}`
    const bound = (arg: ExpressionNode, type: string): string =>
      arg.type === "param" && arg.castType === undefined ? cast(arg, type) : this.printTight(arg)
    const operator = (op: string, type?: string): string =>
      `(${this.printTight(args[0]!)} ${op} ${type === undefined ? this.printTight(args[1]!) : bound(args[1]!, type)})`
    const part = (field: "YEAR" | "MONTH", arg: ExpressionNode): string =>
      `EXTRACT(${field} FROM ${cast(arg, "date")})`
    switch (helper) {
      // PostgreSQL has these with digits for numeric only; ::float8 keeps the result a number.
      case "round":
      case "trunc":
        return `${node.name}(${cast(args[0]!, "numeric")}, ${this.printExpression(args[1]!)})${EXACT.has(node) ? "" : "::float8"}`
      case "concatWs":
        return `concat_ws(${args.map((arg) => bound(arg, "text")).join(", ")})`
      case "dateDiffDay":
        return `(${cast(args[1]!, "date")} - ${cast(args[0]!, "date")})`
      case "dateDiffMonth": {
        const months = (arg: ExpressionNode): string =>
          `(${part("YEAR", arg)} * 12 + ${part("MONTH", arg)})`
        return `(${months(args[1]!)} - ${months(args[0]!)})::int4`
      }
      case "dateDiffYear":
        return `(${part("YEAR", args[1]!)} - ${part("YEAR", args[0]!)})::int4`
      case "jsonContains":
        return operator("@>", "jsonb")
      case "jsonContainedBy":
        return operator("<@", "jsonb")
      case "jsonHasKey":
        return operator("?")
      case "jsonHasAnyKey":
        return operator("?|", "text[]")
      case "jsonHasAllKeys":
        return operator("?&", "text[]")
      case "jsonConcat":
        return operator("||", "jsonb")
      case "jsonDeletePath":
        return operator("#-", "text[]")
      case "jsonSet":
        return `jsonb_set(${this.printExpression(args[0]!)}, ${bound(args[1]!, "text[]")}, ${bound(args[2]!, "jsonb")}, ${this.printExpression(args[3]!).toLowerCase()})`
      case "l2Distance":
        return operator("<->", "vector")
      case "cosineDistance":
        return operator("<=>", "vector")
      case "negativeInnerProduct":
        return operator("<#>", "vector")
      case "l1Distance":
        return operator("<+>", "vector")
      case "textRank": {
        const search = searchOf(args[0])
        return `ts_rank(${this.printTsVector(search)}, ${this.printTsQuery(search)})`
      }
      case "tsHeadline": {
        const search = searchOf(args[1])
        return `ts_headline(${this.printTsConfig(search)}${this.printExpression(args[0]!)}, ${this.printTsQuery(search)}, ${this.printExpression(args[2]!)})`
      }
      case "ftsHighlight":
        throw new InvalidExpressionError(
          "highlight(search, { column, start, stop }) is the SQLite form. On PostgreSQL call highlight(column, search, { start, stop }).",
        )
    }
    return undefined
  }

  protected override printInsert(node: InsertNode): string {
    if (node.insertMode && node.insertMode !== "INSERT") {
      // `INSERT OR IGNORE / REPLACE / ...` is SQLite-only. Point callers
      // at PG's native upsert path so they don't silently ship invalid SQL.
      throw this.lacks("INSERT_OR_IGNORE", node.insertMode)
    }
    const source = node.source && exactSelect(node.source)
    this.#source = source
    const values = mapPreserve(node.values, storedRow)
    const conflict = node.onConflict
    const onConflict =
      conflict && conflict.action !== "nothing"
        ? { ...conflict, action: { set: exactSet(conflict.action.set) } }
        : conflict
    return super.printInsert({ ...node, source, values, onConflict })
  }

  protected override printTableFunction(source: TableFunctionNode): string {
    const { args, columns } = source
    const [first] = args as [ExpressionNode, ...ExpressionNode[]]
    switch (source.fn) {
      case "generate_series": {
        const type = args.every((a) => a.type !== "param" || isInt32(a.value)) ? "int4" : "int8"
        const bounds = args.map((a) => {
          const printed = this.printExpression(a)
          return a.type === "param" ? `CAST(${printed} AS ${type})` : printed
        })
        return `generate_series(${bounds.join(", ")}) ${this.sourceAlias(source, columns)}`
      }
      case "unnest": {
        const typed = first.type !== "param" || first.castType !== undefined
        const element = typed ? undefined : arrayElementOf(first.value)
        const printed = this.printExpression(first)
        const array = element === undefined ? printed : `CAST(${printed} AS ${element.pgType}[])`
        const ordinality = source.ordinality === true ? " WITH ORDINALITY" : ""
        return `unnest(${array})${ordinality} ${this.sourceAlias(source, columns)}`
      }
      case "json_elements": {
        const fn = source.element === "json" ? "jsonb_array_elements" : "jsonb_array_elements_text"
        return `${fn}(${this.#jsonb(first)}) ${this.sourceAlias(source, columns)}`
      }
      case "json_entries":
        return `jsonb_each(${this.#jsonb(first)}) ${this.sourceAlias(source, columns)}`
      case "string_split":
        return `string_to_table(${args.map((a) => this.printExpression(a)).join(", ")}) ${this.sourceAlias(source, columns)}`
    }
  }

  /** The `jsonb` functions take no `json` column. */
  #jsonb(node: ExpressionNode): string {
    return `CAST(${this.printExpression(node)} AS jsonb)`
  }

  protected override printUpdate(node: UpdateNode): string {
    const stored = { ...node, set: exactSet(node.set) }
    if (!isLimited(node, node.from, "pg")) return super.printUpdate(stored)
    const { ctes, where } = this.printLimitedRows(node)
    const update = { ...stored, ctes: [], orderBy: undefined, limit: undefined, where }
    return this.joinClauses([ctes, this.line(super.printUpdate(update))])
  }

  /** PostgreSQL has no `DELETE … JOIN`: a joined table goes to USING and its ON to the predicate. */
  protected override printDelete(node: DeleteNode): string {
    if (isLimited(node, node.using, "pg")) {
      const { ctes, where } = this.printLimitedRows(node)
      const rest = { ...node, ctes: [], orderBy: undefined, limit: undefined, where }
      return this.joinClauses([ctes, this.line(super.printDelete(rest))])
    }
    if (node.joins.length === 0) return super.printDelete(node)
    const { first, rest, on } = movedJoins(node, "pg")
    return super.printDelete({
      ...node,
      using: first,
      joins: rest,
      where: conjunction(on, node.where),
    })
  }

  /**
   * The rows of a limited UPDATE or DELETE. The lock makes two sessions take different rows, and
   * MATERIALIZED makes the LIMIT run once.
   */
  private printLimitedRows(node: UpdateNode | DeleteNode): { ctes: string; where: RawNode } {
    const key = limitedKey(node, "pg")
    const own = node.ctes.length > 0 ? `${this.printCTEs(node.ctes)},` : "WITH"
    const rows = this.nested({
      ...createSelectNode(),
      columns: key.map((column) => ({ type: "column_ref", column })),
      from: node.table,
      where: node.where,
      orderBy: [...(node.orderBy ?? [])],
      limit: node.limit,
      lock: { mode: "UPDATE" },
    })
    const columns = key.map((c) => quoteIdentifier(c, this.dialect)).join(", ")
    const name = quoteIdentifier(LIMITED_ROWS, this.dialect)
    return {
      ctes: `${own} ${name} AS MATERIALIZED ${rows}`,
      where: { type: "raw", sql: `(${columns}) IN (SELECT ${columns} FROM ${name})`, params: [] },
    }
  }
}
