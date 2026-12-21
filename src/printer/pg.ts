import { createSelectNode } from "../ast/nodes.ts"
import type {
  CaseNode,
  CTENode,
  DeleteNode,
  ExpressionNode,
  InNode,
  InsertNode,
  ParamNode,
  RawNode,
  SelectNode,
  UpdateNode,
} from "../ast/nodes.ts"
import type { Dialect } from "../dialect/types.ts"
import { UnsupportedDialectFeatureError } from "../errors.ts"
import { encodeParam } from "../schema/codec.ts"
import { Bound } from "../utils/bind.ts"
import { quoteIdentifier } from "../utils/identifier.ts"
import { validateDataType } from "../utils/security.ts"
import { BasePrinter } from "./base.ts"
import { LIMITED_ROWS, conjunction, isLimited, limitedKey, movedJoins } from "./dml-sources.ts"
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

/** @internal */
export class PgPrinter extends BasePrinter {
  constructor(dialect?: Dialect) {
    super("pg", dialect)
  }

  #source: SelectNode | undefined
  #typedOutputs = true
  /** Outputs of a set operation that take their type from the other operands. */
  readonly #untyped = new WeakSet<ExpressionNode>()
  readonly #recursive = new WeakSet<SelectNode>()
  readonly #casts = new Map<CaseNode, boolean>()

  protected override printParam(node: ParamNode): string {
    const slot = super.printParam(node)
    if (node.castType === undefined) return slot
    validateDataType(node.castType)
    return `${slot.startsWith("-") ? `(${slot})` : slot}::${node.castType}`
  }

  /** The select list of a plain INSERT ... SELECT takes its types from the target columns. */
  protected override printSelect(node: SelectNode): string {
    const outer = this.#typedOutputs
    this.#typedOutputs = node !== this.#source || node.setOp !== undefined
    if (node.setOp !== undefined) this.#matchOperands(node)
    try {
      return super.printSelect(node)
    } finally {
      this.#typedOutputs = outer
    }
  }

  protected override printCTEs(ctes: CTENode[]): string {
    for (const cte of ctes) if (cte.recursive) this.#recursive.add(cte.query)
    return super.printCTEs(ctes)
  }

  /**
   * An output beside a column stays untyped where a cast would change the column's type: `float8`
   * rounds a `numeric` and `timestamptz` shifts a `timestamp`. The first operand of a recursive
   * query keeps its cast, because it gives the query its types.
   */
  #matchOperands(node: SelectNode): void {
    const arms = armsOf(node)
    const unknown = arms.some(
      (arm) => arm.columns.length === 0 || arm.columns.some((c) => c.type === "star"),
    )
    for (const arm of this.#recursive.has(node) ? arms.slice(1) : arms) {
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
        const castType = output.type === "param" ? outputType(output) : "timestamptz"
        const converts = castType === "float8" || castType === "timestamptz"
        if (
          kinds.has("untyped") ||
          (converts && (unknown || kinds.has("expression"))) ||
          (castType === "timestamptz" && node === this.#source)
        ) {
          this.#untyped.add(column)
        }
      }
    }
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
      value: new Bound("array", values),
      castType: `${node.arrayType}[]`,
      visible: params.every((p) => p.visible === true),
    })
    return node.negated ? `(${expr} <> ALL(${list}))` : `(${expr} = ANY(${list}))`
  }

  protected override printInsert(node: InsertNode): string {
    this.#source = node.source
    if (node.insertMode && node.insertMode !== "INSERT") {
      // `INSERT OR IGNORE / REPLACE / ...` is SQLite-only. Point callers
      // at PG's native upsert path so they don't silently ship invalid SQL.
      throw new UnsupportedDialectFeatureError(
        "pg",
        `${node.insertMode} (SQLite-only — use .onConflict({ columns, do: ... }) on PG)`,
      )
    }
    return super.printInsert(node)
  }

  protected override printUpdate(node: UpdateNode): string {
    if (!isLimited(node, node.from, "pg")) return super.printUpdate(node)
    const { ctes, where } = this.printLimitedRows(node)
    const update = { ...node, ctes: [], orderBy: undefined, limit: undefined, where }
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
