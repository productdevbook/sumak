import { checkQueryOptions, checkTableHints } from "../ast/hints.ts"
import type { MssqlQueryHint, TableHints, TableSample } from "../ast/hints.ts"
import { MSSQL_ACTION_FUNCTION_NAME } from "../ast/mssql-action.ts"
import type {
  ASTNode,
  ArrayExprNode,
  BinaryOpNode,
  CastNode,
  CTENode,
  ColumnRefNode,
  DateIntervalNode,
  DeleteNode,
  ExpressionNode,
  FrameSpec,
  FullTextSearchNode,
  FunctionCallNode,
  FunctionHelper,
  GroupingExprNode,
  InNode,
  InsertNode,
  IsJsonNode,
  JoinNode,
  JsonAccessNode,
  JsonFromNode,
  JsonShape,
  LiteralNode,
  MergeNode,
  OnConflictNode,
  OrderByNode,
  QuantifiedExprNode,
  SelectNode,
  TableFunctionNode,
  TableRefNode,
  TemporalClause,
  TupleNode,
  UpdateNode,
  WindowFunctionNode,
} from "../ast/nodes.ts"
import { outputName } from "../ast/output-name.ts"
import { unsupportedForm } from "../dialect/features.ts"
import { MSSQL_REFUSED } from "../dialect/refused.ts"
import type { Dialect } from "../dialect/types.ts"
import type { Engine } from "../dialect/version.ts"
import {
  InvalidArgumentError,
  InvalidExpressionError,
  InvalidNodeError,
  InvalidQueryError,
} from "../errors.ts"
import type { CompiledQuery } from "../types.ts"
import { quoteAlias, quoteIdentifier } from "../utils/identifier.ts"
import { isInt32 } from "../utils/integer.ts"
import { assertValuesRows } from "../utils/limits.ts"
import { validateDataType } from "../utils/security.ts"
import { withFilterAsCase } from "./aggregate-filter.ts"
import { mssqlCastType } from "./cast-types.ts"
import { distinctOnAsRowNumber } from "./distinct-on.ts"
import { LIMITED_ROWS, isLimited, sourceJoins, throughRows } from "./dml-sources.ts"
import { ExcludedRefs } from "./excluded.ts"
import { qualifiedKeys, withoutName } from "./json-from.ts"
import { lowerBothSides } from "./like-insensitive.ts"
import { lockHints } from "./lock-hints.ts"
import type { LockHints } from "./lock-hints.ts"
import { MergingPrinter } from "./merging.ts"
import { openJsonAccess } from "./openjson.ts"
import {
  assertFrameKeys,
  needsNullKey,
  ordinalNullKey,
  withResolvedNullKeys,
} from "./order-nulls.ts"
import { assertTies } from "./ranked-select.ts"
import { assertRepeatable } from "./repeatable.ts"
import { rowPairs } from "./row-values.ts"
import type { RowPair } from "./row-values.ts"
import { collectSetOperationCtes, cutsRows, hasDistinctOn, withoutCtes } from "./set-operation.ts"
import type { PrintOptions } from "./types.ts"

const DATETRUNC_UNITS: Readonly<Record<string, string>> = {
  year: "year",
  quarter: "quarter",
  month: "month",
  week: "iso_week",
  day: "day",
  hour: "hour",
  minute: "minute",
  second: "second",
  millisecond: "millisecond",
  milliseconds: "millisecond",
  microsecond: "microsecond",
  microseconds: "microsecond",
}

const CONDITION_OPS: ReadonlySet<string> = new Set([
  "AND",
  "OR",
  "=",
  "!=",
  "<>",
  "<",
  ">",
  "<=",
  ">=",
  "LIKE",
  "NOT LIKE",
  "ILIKE",
  "NOT ILIKE",
  "IS",
  "IS NOT",
  "IS DISTINCT FROM",
  "IS NOT DISTINCT FROM",
])

const NEVER_NULL_CONDITIONS: ReadonlySet<string> = new Set(["is_null", "exists"])

function isTrue(node: ExpressionNode): boolean {
  if (node.type === "literal") return node.value === true
  return node.type === "raw" && node.sql.trim().toLowerCase() === "true"
}

const ORDER_OPS: ReadonlySet<string> = new Set(["<", "<=", ">", ">="])

const AGGREGATES: ReadonlySet<string> = new Set([
  "COUNT",
  "SUM",
  "AVG",
  "MIN",
  "MAX",
  "STDDEV",
  "STDDEV_POP",
  "STDDEV_SAMP",
  "VARIANCE",
  "VAR_POP",
  "VAR_SAMP",
  "STRING_AGG",
])

// SQL Server refuses `FETCH NEXT 0 ROWS`, and TOP binds to one operand of a set operation.
const PAST_EVERY_ROW = "9223372036854775807"

function isZero(node: ExpressionNode | undefined): boolean {
  return node?.type === "literal" && node.value === 0
}

function isLogical(node: ExpressionNode): boolean {
  return (
    (node.type === "binary_op" && (node.op === "AND" || node.op === "OR")) ||
    (node.type === "unary_op" && node.op.toUpperCase() === "NOT")
  )
}

function isCondition(node: ExpressionNode): boolean {
  switch (node.type) {
    case "binary_op":
      return CONDITION_OPS.has(node.op.toUpperCase())
    case "unary_op":
      return node.op.toUpperCase() === "NOT"
    case "between":
    case "in":
    case "is_null":
    case "is_json":
    case "exists":
    case "full_text_search":
      return true
    default:
      return false
  }
}

const OPENJSON_TYPES = { integer: "int", number: "float", text: "nvarchar(max)" } as const

function queryHint(hint: MssqlQueryHint): string {
  if (typeof hint === "string") return hint
  return "maxdop" in hint ? `MAXDOP ${hint.maxdop}` : `MAXRECURSION ${hint.maxrecursion}`
}

/** The unique keys a MERGE matches on: the conflict target, or every key of the table. */
function mergeKeys(
  conflict: OnConflictNode,
  inserted: readonly string[],
  many: boolean,
): readonly (readonly string[])[] {
  if (conflict.keys === undefined) {
    throw new InvalidNodeError(
      "An upsert on SQL Server needs the table's unique keys in `onConflict.keys`.",
    )
  }
  const refuse = (feature: string, runsOn: readonly Engine[] = ["pg", "sqlite"]): never => {
    throw unsupportedForm("mssql", feature, runsOn)
  }
  const nameList = (columns: readonly string[]): string => columns.join(", ")
  if (conflict.columns.length > 0) {
    const wanted = new Set(conflict.columns)
    const same = conflict.keys.filter(
      (k) => k.columns.length === wanted.size && k.columns.every((c) => wanted.has(c)),
    )
    const key = same.find((k) => k.problem === undefined)
    const target = `onConflict([${nameList(conflict.columns)}])`
    if (key === undefined) {
      const nullable = same.some((k) => k.problem === "nullable")
      return refuse(
        nullable
          ? `${target} on a nullable key (SQL Server treats two NULLs as a conflict; make the columns NOT NULL)`
          : `${target} on columns that are not a primary key, a unique constraint or an unfiltered unique index of the schema`,
        nullable ? undefined : [],
      )
    }
    const missing = key.columns.filter((c) => !inserted.includes(c))
    if (missing.length > 0) {
      return refuse(
        `${target} without a value for ${nameList(missing)} (the MERGE matches on the inserted values)`,
      )
    }
    return [key.columns]
  }
  const found = new Map<string, readonly string[]>()
  for (const { columns, identity, problem } of conflict.keys) {
    const missing = columns.filter((c) => !inserted.includes(c))
    if (missing.some((c) => identity.includes(c))) continue
    if (problem !== undefined) {
      return refuse(
        `onConflict() with no columns on a table with a ${problem === "expression" ? "unique index over an expression" : `${problem} unique key (${nameList(columns)})`} (name the conflict columns)`,
      )
    }
    if (missing.length > 0) {
      return refuse(
        `onConflict() with no columns and no value for the key column ${nameList(missing)} (give it a value, or name the conflict columns)`,
      )
    }
    found.set([...columns].sort().join("\u0000"), columns)
  }
  if (found.size > 1 && many) {
    return refuse(
      "onConflict() with no columns for several rows on a table with several unique keys (insert the rows one at a time, or name the conflict columns)",
    )
  }
  return [...found.values()]
}

/** @internal */
export class MssqlPrinter extends MergingPrinter {
  constructor(dialect?: Dialect) {
    super("mssql", dialect, MSSQL_REFUSED)
  }

  /** Style 126 writes every fractional digit, and CAST reads it back whatever the session's language. */
  protected override printCast(node: CastNode): string {
    if (node.exact === undefined) return super.printCast(node)
    validateDataType(node.dataType)
    const expr = this.printExpression(node.expr)
    return node.exact === "text"
      ? `CONVERT(nvarchar(50), ${expr}, 126)`
      : `CAST(${expr} AS ${node.dataType})`
  }

  protected override castType(dataType: string): string {
    return mssqlCastType(dataType)
  }

  protected override printTemporalClause(clause: TemporalClause): string {
    switch (clause.kind) {
      case "as_of":
        return `FOR SYSTEM_TIME AS OF ${this.printExpression(clause.timestamp)}`
      case "from_to":
        return `FOR SYSTEM_TIME FROM ${this.printExpression(clause.start)} TO ${this.printExpression(clause.end)}`
      case "between":
        return `FOR SYSTEM_TIME BETWEEN ${this.printExpression(clause.start)} AND ${this.printExpression(clause.end)}`
      case "contained_in":
        return `FOR SYSTEM_TIME CONTAINED IN (${this.printExpression(clause.start)}, ${this.printExpression(clause.end)})`
      case "all":
        return "FOR SYSTEM_TIME ALL"
    }
  }

  #output: { prefix: string; target: string } | undefined
  #position: "predicate" | "value" = "value"
  #noSubquery: string | undefined
  #groupingItem = false

  #ctes: ReadonlySet<string> = new Set()
  #locks: LockHints | undefined
  #outermost = false

  override print(node: ASTNode, options?: PrintOptions): CompiledQuery {
    this.#ctes = new Set("ctes" in node ? node.ctes.map((c) => c.name) : [])
    this.#outermost = node.type === "select"
    return super.print(node, options)
  }

  protected override printSelect(node: SelectNode): string {
    const outer = this.#output
    const position = this.#position
    const ctes = this.#ctes
    const locks = this.#locks
    const outermost = this.#outermost
    const noSubquery = this.#noSubquery
    this.#output = undefined
    this.#noSubquery = undefined
    this.#position = "value"
    this.#locks = undefined
    this.#outermost = false
    try {
      if (node.options?.mssql !== undefined && !outermost) {
        throw new InvalidQueryError(
          "option() belongs to the whole statement: SQL Server takes OPTION (…) once, at its end. Call it on the outer query.",
        )
      }
      return this.#printSelectBody(
        hasDistinctOn(node) ? this.#distinctOnAsRowNumber(node, outermost) : node,
      )
    } finally {
      this.#output = outer
      this.#position = position
      this.#ctes = ctes
      this.#locks = locks
      this.#outermost = outermost
      this.#noSubquery = noSubquery
    }
  }

  /** SQL Server rejects ORDER BY in a subquery without TOP or OFFSET, where the order has no effect. */
  #distinctOnAsRowNumber(node: SelectNode, outermost: boolean): SelectNode {
    const numbered = distinctOnAsRowNumber(node, "mssql", (key) => {
      return isCondition(key) && !NEVER_NULL_CONDITIONS.has(key.type)
    })
    return outermost || cutsRows(node) ? numbered : { ...numbered, orderBy: [] }
  }

  /**
   * SQL Server has no boolean type: a condition is not a value and a value is not a condition.
   * Where a truth value is needed (WHERE, ON, HAVING, CASE WHEN, operands of AND / OR / NOT) a
   * boolean literal or column is spelled as a comparison; where a value is needed (select list,
   * SET, VALUES, arguments, ORDER BY) a comparison is spelled as CASE WHEN … THEN 1 ELSE 0 END.
   */
  protected override printPredicate(node: ExpressionNode): string {
    const outer = this.#position
    this.#position = "predicate"
    try {
      return this.printExpression(node)
    } finally {
      this.#position = outer
    }
  }

  protected override printExpression(node: ExpressionNode): string {
    const position = this.#position
    this.#position = isLogical(node) ? "predicate" : "value"
    try {
      if (position === "predicate") {
        if (node.type === "literal" && typeof node.value === "boolean") {
          return node.value ? "(1=1)" : "(1=0)"
        }
        if (node.type === "column_ref" && node.alias === undefined) {
          return `(${super.printExpression(node)} = 1)`
        }
      } else if (isCondition(node)) {
        const alias = node.type === "full_text_search" ? node.alias : undefined
        const bare: ExpressionNode =
          node.type === "full_text_search" ? { ...node, alias: undefined } : node
        const asValue = `CASE WHEN ${super.printExpression(bare)} THEN 1 ELSE 0 END`
        return alias === undefined ? asValue : `${asValue} AS ${quoteAlias(alias, this.dialect)}`
      }
      return super.printExpression(node)
    } finally {
      this.#position = position
    }
  }

  protected override printEmbedded(node: ExpressionNode): string {
    return isCondition(node) ? this.printPredicate(node) : this.printExpression(node)
  }

  protected override printColumnRef(node: ColumnRefNode): string {
    const scope = this.#output
    if (scope && (node.table === undefined || node.table === scope.target)) {
      const alias = node.alias ? ` AS ${quoteAlias(node.alias, this.dialect)}` : ""
      return `${scope.prefix}.${quoteIdentifier(node.column, this.dialect)}${alias}`
    }
    return super.printColumnRef(node)
  }

  #printOutput(
    returning: readonly ExpressionNode[],
    prefix: "INSERTED" | "DELETED",
    target: string,
    star: (r: ExpressionNode & { type: "star" }) => string,
  ): string {
    const outer = this.#output
    this.#output = { prefix, target }
    try {
      return returning.map((r) => (r.type === "star" ? star(r) : this.printOutput(r))).join(", ")
    } finally {
      this.#output = outer
    }
  }

  protected override printJsonValue(shape: JsonShape, sql: string): string {
    switch (shape) {
      case "int64":
        return `CONVERT(nvarchar(20), ${sql})`
      case "numeric":
        return `CONVERT(nvarchar(50), ${sql})`
      case "money":
        return `CONVERT(nvarchar(50), ${sql}, 2)`
      case "float":
        return `CONVERT(nvarchar(40), CAST(${sql} AS float), 3)`
      case "binary":
        return `CONVERT(varchar(max), ${sql}, 2)`
      case "text":
        return `CONVERT(nvarchar(max), ${sql})`
      default:
        return sql
    }
  }

  protected override printJsonFrom(node: JsonFromNode): string {
    const rows = this.deeper(() => {
      const columns = this.jsonOutputs(node).map(({ name, shape }, i): ExpressionNode => {
        const value = this.printExpression(withoutName(node.query.columns[i]!))
        return {
          type: "raw",
          sql: `${this.printJsonValue(shape, value)} AS ${quoteAlias(name, this.dialect)}`,
          params: [],
        }
      })
      const orderBy = qualifiedKeys(node.query)
      const form =
        node.kind === "array"
          ? "FOR JSON PATH, INCLUDE_NULL_VALUES"
          : "FOR JSON PATH, INCLUDE_NULL_VALUES, WITHOUT_ARRAY_WRAPPER"
      return this.joinClauses([
        this.printSelect({ ...node.query, columns, orderBy }),
        this.line(form),
      ])
    })
    return node.kind === "array"
      ? `JSON_QUERY(coalesce(${this.wrap(rows)}, N'[]'))`
      : `JSON_QUERY(${this.wrap(rows)})`
  }

  protected override printSetOperand(query: SelectNode): string {
    if (query.lock) {
      throw unsupportedForm(this.info, `FOR ${query.lock.mode} with a set operation`)
    }
    if (query.orderBy.length > 0 && !query.limit && !query.offset) {
      throw unsupportedForm(
        this.info,
        "ORDER BY in a set-operation operand (SQL Server accepts it only with TOP or OFFSET/FETCH; add .limit() to the operand or order the combined result)",
        ["pg", "mysql", "mariadb"],
      )
    }
    return super.printSetOperand(query)
  }

  #printSelectBody(select: SelectNode): string {
    const node = withResolvedNullKeys(select)
    const hints = node.options === undefined ? undefined : checkQueryOptions(node.options).mssql

    assertTies(node)
    if (node.withTies && (node.offset || node.setOp)) {
      throw unsupportedForm(
        this.info,
        `WITH TIES with ${node.offset ? "an OFFSET" : "a set operation"} (SQL Server has it only in SELECT TOP (n))`,
        node.setOp ? ["pg"] : ["pg", "mariadb"],
      )
    }
    if ((node.distinct || node.setOp) && node.orderBy.some(needsNullKey)) {
      throw unsupportedForm(
        this.info,
        `NULLS FIRST/LAST in a ${node.distinct ? "SELECT DISTINCT" : "set operation"} (SQL Server sorts it by its output columns only; order an outer query instead)`,
        ["pg", "sqlite"],
      )
    }

    const ctes = node.setOp ? collectSetOperationCtes(node) : node.ctes
    let sql = ctes.length > 0 ? this.append("", this.printCTEs(ctes)) : ""
    this.depth += this.leftGroups(node)

    if (ctes.length > 0) this.#ctes = new Set([...this.#ctes, ...ctes.map((c) => c.name)])
    if (node.lock) this.#locks = lockHints(node, node.lock, this.#ctes, this.info)

    // SQL Server supports OVER but not the SQL:2003 named `WINDOW` clause —
    // there's no way to register a reusable window spec on a SELECT. Reject
    // both halves of the feature with a single error pointing at the
    // workaround (repeat the spec inline on each OVER).
    if (node.windows && node.windows.length > 0) {
      throw unsupportedForm(
        this.info,
        "named WINDOW clause (SQL Server has no `WINDOW name AS (...)` — repeat the spec inline on each OVER(...))",
        ["pg", "mysql", "mariadb", "sqlite"],
      )
    }

    let body = this.append(node.setOp ? "" : sql, this.line("SELECT"))

    if (node.distinct) body += " DISTINCT"

    // MSSQL: TOP N instead of LIMIT (only when no OFFSET and no set-op).
    // `SELECT TOP 10 ... UNION SELECT ...` applies TOP only to the left
    // arm on SQL Server — silently returns fewer rows than the user
    // expected. For UNION with a limit, the outer query uses
    // `OFFSET 0 ROWS FETCH NEXT N ROWS ONLY` instead; when there's no
    // set-op we still prefer the shorter `TOP N` form.
    const noRows = isZero(node.limit)
    if (node.limit && (!node.offset || noRows) && !node.setOp) {
      body += ` TOP (${this.printRowCount(node.limit, "limit")})${node.withTies ? " WITH TIES" : ""}`
    }

    body = this.appendSelectBody(body, node)

    // MSSQL: UNION / INTERSECT / EXCEPT come between HAVING and ORDER BY —
    // the outer query's ORDER BY + OFFSET/FETCH apply to the combined
    // result, not to the left arm. Emitting OFFSET/FETCH before the
    // set-op was invalid SQL (SQL Server rejects the statement).
    sql = node.setOp ? this.append(sql, this.line(this.printSetOperations(body, node))) : body

    if (node.orderBy.length > 0) {
      const terms = node.orderBy.map((o) => this.printOrderBy(o)).join(", ")
      sql = this.appendClause(sql, "ORDER BY", terms)
    }

    // MSSQL: OFFSET/FETCH instead of LIMIT/OFFSET (requires ORDER BY).
    // When a set-op is present we couldn't emit TOP (it would bind to the
    // left arm only), so any `.limit()` must land here as a FETCH clause
    // even without an explicit OFFSET.
    // `.offset(0)` prints too, so page 1 and page 2 share one statement text.
    const needsOffsetFetch = node.setOp ? node.limit || node.offset : node.offset && !noRows
    if (needsOffsetFetch) {
      if (node.orderBy.length === 0) {
        throw unsupportedForm(
          this.info,
          "OFFSET/FETCH requires ORDER BY on SQL Server — add .orderBy(...) before .offset()/.limit()",
          ["pg", "mysql", "mariadb", "sqlite"],
        )
      }
      if (noRows) {
        sql = this.append(sql, this.line(`OFFSET ${PAST_EVERY_ROW} ROWS`))
      } else {
        const offset = node.offset ? this.printRowCount(node.offset, "offset") : "0"
        sql = this.append(sql, this.line(`OFFSET ${offset} ROWS`))
        if (node.limit) {
          const fetch = this.printRowCount(node.limit, "fetch")
          sql = this.append(sql, this.line(`FETCH NEXT ${fetch} ROWS ONLY`))
        }
      }
    }

    if (hints !== undefined) {
      sql = this.append(sql, this.line(`OPTION (${hints.map(queryHint).join(", ")})`))
    }

    return sql
  }

  protected override printTableRef(ref: TableRefNode): string {
    if (!this.#locks?.tables.has(ref)) return super.printTableRef(ref)
    const own = ref.hints === undefined ? [] : this.#tableHints(checkTableHints(ref.hints))
    const table = super.printTableRef({ ...ref, hints: undefined })
    return `${table} WITH (${[...new Set([...this.#locks.hints, ...own])].join(", ")})`
  }

  /**
   * SQL Server supports recursive CTEs but does not accept the
   * `RECURSIVE` keyword — `WITH cte AS (...)` is used for both recursive
   * and non-recursive CTEs. Emitting `WITH RECURSIVE` is a syntax error.
   */
  protected override printCTEs(ctes: CTENode[]): string {
    return `WITH ${ctes.map((c) => this.printCTE(c)).join(", ")}`
  }

  protected override printTableSample(sample: TableSample): string {
    if (sample.method === "bernoulli") {
      throw unsupportedForm(
        this.info,
        'TABLESAMPLE BERNOULLI (SQL Server samples pages; use method: "system")',
        ["pg"],
      )
    }
    if (sample.seed !== undefined && sample.seed < 1) {
      throw new InvalidArgumentError("tableSample() seed must be 1 or more on SQL Server")
    }
    const seed = sample.seed === undefined ? "" : ` REPEATABLE (${sample.seed})`
    return `TABLESAMPLE (${sample.percent} PERCENT)${seed}`
  }

  #tableHints(hints: TableHints): string[] {
    const index = hints.mssql?.index?.map((n) => quoteIdentifier(n, this.dialect)).join(", ")
    return [...(hints.mssql?.table ?? []), ...(index === undefined ? [] : [`INDEX(${index})`])]
  }

  protected override printTableHints(hints: TableHints): string {
    const list = this.#tableHints(hints)
    return list.length === 0 ? "" : `WITH (${list.join(", ")})`
  }

  protected override printTableFunction(source: TableFunctionNode): string {
    const [first] = source.args as [ExpressionNode, ...ExpressionNode[]]
    switch (source.fn) {
      case "generate_series": {
        const column = quoteIdentifier(source.columns[0]!, this.dialect)
        return `(SELECT value AS ${column} FROM GENERATE_SERIES(${this.#seriesBounds(source.args)})) ${this.sourceAlias(source)}`
      }
      case "json_elements": {
        const type = source.element === "json" ? undefined : OPENJSON_TYPES[source.element!]
        const shape = type === undefined ? "" : ` WITH (value ${type} '$')`
        return `OPENJSON(${this.printExpression(first)})${shape} ${this.sourceAlias(source)}`
      }
      case "json_entries":
        return `OPENJSON(${this.printExpression(first)}) ${this.sourceAlias(source)}`
      case "string_split": {
        const separator = source.args[1]!
        if (separator.type !== "param" || String(separator.value).length !== 1) {
          throw new InvalidArgumentError(
            "stringSplit() takes a separator of one character on SQL Server",
          )
        }
        return `STRING_SPLIT(${this.printExpression(first)}, ${this.printExpression(separator)}) ${this.sourceAlias(source)}`
      }
      case "unnest":
        return super.printTableFunction(source)
    }
  }

  /**
   * SQL Server counts down when start is after stop and no step is given; PostgreSQL returns no
   * row. The step is written out unless the bounds are known to go up. All bounds have one type, so
   * a column is cast too when a bound needs 64 bits.
   */
  #seriesBounds(args: readonly ExpressionNode[]): string {
    const values = args.map((a) => (a.type === "param" ? a.value : undefined))
    const wide = values.some((v) => typeof v === "number" && !isInt32(v))
    const bounds = args.map((a) => {
      const printed = this.printExpression(a)
      return wide ? `CAST(${printed} AS bigint)` : printed
    })
    const [start, stop] = values
    const up = typeof start === "number" && typeof stop === "number" && start <= stop
    if (args.length === 2 && !up) bounds.push(wide ? "CAST(1 AS bigint)" : "1")
    return bounds.join(", ")
  }

  /**
   * SQL Server has no boolean type — `TRUE` / `FALSE` are not literals,
   * they are identifiers (and unbound ones). Boolean literals must be
   * emitted as `1` / `0` (the BIT domain). Every path that routes
   * through `printLiteral` (bare `lit(true)`, `IS NOT DISTINCT FROM
   * true`, `CASE WHEN … THEN true`, etc.) otherwise produces
   * unexecutable SQL.
   */
  protected override printLiteral(node: LiteralNode): string {
    if (typeof node.value === "boolean") return node.value ? "1" : "0"
    return super.printLiteral(node)
  }

  /**
   * SQL Server has no `EXPLAIN` keyword; query plans are obtained via
   * session-scoped `SET SHOWPLAN_ALL ON` (text plan) / `SET STATISTICS
   * PROFILE ON` (runtime stats). Neither is a prefix on the statement,
   * so there's no clean translation — refuse with a pointer.
   */
  protected override printExplain(_node: import("../ast/nodes.ts").ExplainNode): string {
    throw unsupportedForm(
      this.info,
      "EXPLAIN (SQL Server uses session-scoped SET SHOWPLAN_ALL ON or SET STATISTICS PROFILE ON — emit those separately)",
      ["pg", "mysql", "mariadb", "sqlite"],
    )
  }

  /**
   * SQL Server has no `->` / `->>` / `#>` / `#>>`: a chain of them is one
   * scalar subquery over `OPENJSON`. SQL Server allows no subquery in
   * `GROUP BY`, in an aggregate or in `OUTPUT`.
   */
  protected override printJsonAccess(node: JsonAccessNode): string {
    this.requires("JSON_ARROW")
    const place = this.#output ? "OUTPUT" : this.#noSubquery
    if (place !== undefined) {
      throw unsupportedForm(
        this.info,
        `JSON access in ${place} (it is printed as a subquery, which SQL Server does not allow there; read the value in a derived table first)`,
        ["pg", "mysql", "sqlite"],
      )
    }
    return this.withAlias(
      node,
      openJsonAccess(node, (e) => this.printExpression(e)),
    )
  }

  #withoutSubquery<T>(place: string | undefined, print: () => T): T {
    const outer = this.#noSubquery
    this.#noSubquery = place ?? outer
    try {
      return print()
    } finally {
      this.#noSubquery = outer
    }
  }

  protected override printGroupBy(items: readonly ExpressionNode[]): string {
    if (items.some((item) => item.type === "param")) {
      throw unsupportedForm(
        this.info,
        "GROUP BY of a value that reads no column (leave it out of groupBy(): it is the same in every row)",
        ["pg", "mysql", "sqlite"],
      )
    }
    return this.#withoutSubquery("GROUP BY", () => super.printGroupBy(items))
  }

  /** `ROLLUP ((a, b), c)`: the one place where SQL Server takes a list of columns as an item. */
  protected override printGrouping(node: GroupingExprNode): string {
    const outer = this.#groupingItem
    this.#groupingItem = true
    try {
      return super.printGrouping(node)
    } finally {
      this.#groupingItem = outer
    }
  }

  protected override printFunctionCall(node: FunctionCallNode): string {
    const aggregate = !this.insideOver && AGGREGATES.has(node.name.toUpperCase())
    return this.#withoutSubquery(aggregate ? `${node.name}()` : undefined, () =>
      super.printFunctionCall(node),
    )
  }

  protected override printGraphTable(
    _node: import("../ast/graph-nodes.ts").GraphTableNode,
  ): string {
    throw unsupportedForm(
      this.info,
      "SQL:2023 GRAPH_TABLE (MSSQL has its own node/edge MATCH() graph syntax — not the SQL/PGQ standard)",
      ["pg"],
    )
  }

  /**
   * `LATERAL` is `CROSS APPLY` (inner, cross) or `OUTER APPLY` (left), which take no ON condition: a
   * condition on a table function filters it inside the APPLY.
   */
  protected override printJoin(node: JoinNode): string {
    if (!node.lateral) return super.printJoin(node)
    if (node.joinType === "RIGHT" || node.joinType === "FULL") {
      throw unsupportedForm(this.info, `${node.joinType} JOIN LATERAL`)
    }
    const apply = node.joinType === "LEFT" ? "OUTER APPLY" : "CROSS APPLY"
    const { table } = node
    if (node.on && !isTrue(node.on)) {
      if (table.type === "table_function") {
        const source = this.printSource(table)
        return `${apply} (SELECT * FROM ${source} WHERE ${this.printPredicate(node.on)}) ${this.sourceAlias(table)}`
      }
      throw unsupportedForm(
        this.info,
        "a condition on a lateral join (move the join condition into the lateral subquery's WHERE)",
        ["pg", "mysql"],
      )
    }
    if (
      table.type === "subquery" &&
      table.query.columns.some((c) => c.type !== "star" && outputName(c) === undefined)
    ) {
      throw unsupportedForm(
        this.info,
        "a lateral subquery with a column that has no name (give it an alias)",
        ["pg", "mysql"],
      )
    }
    return `${apply} ${this.printSource(table)}`
  }

  /**
   * SQL Server supports OVER but rejects `OVER <name>` (the named-window
   * reference form). The matching `WINDOW` clause is also unavailable —
   * `printSelect` rejects a non-empty `windows` slot already, but a
   * stray `WindowFunctionNode.windowName` in a subquery / CTE wouldn't
   * pass through that guard. Reject here too.
   */
  protected override printWindowFunction(node: WindowFunctionNode): string {
    if (node.windowName !== undefined) {
      throw unsupportedForm(
        this.info,
        "named WINDOW reference (`OVER <name>` — SQL Server requires the spec inline on each OVER(...))",
        ["pg", "mysql", "mariadb", "sqlite"],
      )
    }
    assertFrameKeys(node.orderBy, node.frame, "mssql")
    return super.printWindowFunction(node)
  }

  /**
   * SQL Server has no SQL:2011 `EXCLUDE` frame clause; the parser
   * rejects `EXCLUDE { CURRENT ROW | GROUP | TIES | NO OTHERS }`
   * outright. Refuse at print time via the `FRAME_EXCLUDE` feature
   * flag rather than emitting invalid SQL.
   */
  protected override printFrameSpec(frame: FrameSpec): string {
    if (frame.exclude !== undefined) {
      this.requires("FRAME_EXCLUDE")
    }
    return super.printFrameSpec(frame)
  }

  protected override printInsert(node: InsertNode): string {
    if (node.unnest !== undefined) this.requires("PG_ARRAY_FNS")
    if (node.onDuplicateKeyUpdate && node.onDuplicateKeyUpdate.length > 0) {
      this.requires("ON_DUPLICATE_KEY_UPDATE")
    }
    if (node.insertMode && node.insertMode !== "INSERT") {
      throw this.lacks("INSERT_OR_IGNORE", node.insertMode)
    }
    if (node.overriding) {
      // MSSQL has no inline `OVERRIDING` clause. The closest analogue
      // is `SET IDENTITY_INSERT <table> ON`, but that's a separate
      // statement with session-scoped state — silently rewriting one
      // into the other would surprise callers.
      this.requires("INSERT_OVERRIDING")
    }
    if (node.onConflict) return this.#printUpsert(node, node.onConflict)

    const parts: string[] = []

    if (node.ctes.length > 0) {
      parts.push(this.printCTEs(node.ctes))
    }

    parts.push(this.line("INSERT INTO"), this.printTableRef(node.table))

    if (node.columns.length > 0) {
      parts.push(`(${node.columns.map((c) => quoteIdentifier(c, this.dialect)).join(", ")})`)
    }

    // MSSQL: OUTPUT instead of RETURNING
    if (node.returning.length > 0) {
      parts.push(this.line("OUTPUT"), this._outputCols(node.returning, "INSERTED", node.table))
    }

    if (node.defaultValues) {
      parts.push(this.line("DEFAULT VALUES"))
    } else if (node.source) {
      this.#outermost = true
      parts.push(this.line(this.printSelect(node.source)))
      this.#outermost = false
    } else {
      assertValuesRows(node.values.length, node, this.dialect)
      parts.push(this.line("VALUES"))
      const rows = node.values.map(
        (row) => `(${row.map((v) => this.printExpression(v)).join(", ")})`,
      )
      parts.push(rows.join(", "))
    }

    return this.joinClauses(parts)
  }

  protected override printUpdate(node: UpdateNode): string {
    if (isLimited(node, node.from, "mssql")) return this.#printLimited(node)
    const sources = sourceJoins(node.from, node.joins).map((j) => j.table)
    // With an alias, or with the target among the sources, T-SQL finds the target in FROM.
    const inFrom =
      node.table.alias !== undefined ||
      sources.some(
        (s) => s.type === "table_ref" && s.name.toLowerCase() === node.table.name.toLowerCase(),
      )
    const parts: string[] = []

    if (node.ctes.length > 0) {
      parts.push(this.printCTEs(node.ctes))
    }

    parts.push(
      this.line("UPDATE"),
      node.table.alias === undefined
        ? this.printTableRef(node.table)
        : quoteIdentifier(node.table.alias, this.dialect),
      this.line("SET"),
    )

    const sets = node.set.map(
      (s) => `${quoteIdentifier(s.column, this.dialect)} = ${this.printExpression(s.value)}`,
    )
    parts.push(sets.join(", "))

    // MSSQL: OUTPUT instead of RETURNING
    if (node.returning.length > 0) {
      parts.push(this.line("OUTPUT"), this._outputCols(node.returning, "INSERTED", node.table))
    }

    // MSSQL `UPDATE t SET ... FROM t INNER JOIN ... WHERE`: FROM precedes JOINs.
    if (inFrom) {
      const joins = sourceJoins(node.from, node.joins)
      parts.push(this.line("FROM"), this.printSourceList(node.table, joins))
    } else if (node.from) {
      parts.push(this.line("FROM"), this.printSourceList(node.from, node.joins))
    } else {
      for (const join of node.joins) parts.push(this.line(this.printJoin(join)))
    }

    if (node.where) {
      parts.push(this.line("WHERE"), this.printPredicate(node.where))
    }

    return this.joinClauses(parts)
  }

  protected override printDelete(node: DeleteNode): string {
    if (isLimited(node, node.using, "mssql")) return this.#printLimited(node)
    const joins = sourceJoins(node.using, node.joins)
    const parts: string[] = []

    if (node.ctes.length > 0) {
      parts.push(this.printCTEs(node.ctes))
    }

    // MSSQL multi-table DELETE: `DELETE <target> FROM <target> <joins>`.
    // The target alias (or bare name) precedes FROM; the base printer's
    // `DELETE FROM t INNER JOIN …` form is a MSSQL parse error.
    if (joins.length > 0) {
      const tableName = node.table.alias ?? node.table.name
      parts.push(this.line("DELETE"), quoteIdentifier(tableName, this.dialect))
      // MSSQL: OUTPUT sits between target and FROM on delete-with-join.
      if (node.returning.length > 0) {
        parts.push(this.line("OUTPUT"), this._outputCols(node.returning, "DELETED", node.table))
      }
      parts.push(this.line("FROM"), this.printTableRef(node.table))
      for (const join of joins) parts.push(this.line(this.printJoin(join)))
      if (node.where) parts.push(this.line("WHERE"), this.printPredicate(node.where))
      return this.joinClauses(parts)
    }

    parts.push(this.line("DELETE FROM"), this.printTableRef(node.table))

    // MSSQL: OUTPUT instead of RETURNING
    if (node.returning.length > 0) {
      parts.push(this.line("OUTPUT"), this._outputCols(node.returning, "DELETED", node.table))
    }

    if (node.where) {
      parts.push(this.line("WHERE"), this.printPredicate(node.where))
    }

    return this.joinClauses(parts)
  }

  /** `UPDATE` and `DELETE` have no ORDER BY; a CTE with TOP is updatable. */
  #printLimited(node: UpdateNode | DeleteNode): string {
    const own = node.ctes.length > 0 ? `${this.printCTEs(node.ctes)},` : "WITH"
    const name = quoteIdentifier(LIMITED_ROWS, this.dialect)
    const rows = this.deeper(() => {
      const select = [
        this.line(`SELECT TOP (${this.printRowCount(node.limit!, "limit")}) *`),
        this.line(`FROM ${this.printTableRef(node.table)}`),
      ]
      if (node.where) select.push(this.line("WHERE"), this.printPredicate(node.where))
      if (node.orderBy && node.orderBy.length > 0) {
        select.push(this.line("ORDER BY"), node.orderBy.map((o) => this.printOrderBy(o)).join(", "))
      }
      return this.joinClauses(select)
    })
    const parts = [`${own} ${name} AS ${this.wrap(rows)}`]
    if (node.type === "update") {
      const sets = node.set.map(
        (s) =>
          `${quoteIdentifier(s.column, this.dialect)} = ${this.printExpression(throughRows(s.value, node.table))}`,
      )
      parts.push(this.line("UPDATE"), name, this.line("SET"), sets.join(", "))
    } else {
      parts.push(this.line("DELETE FROM"), name)
    }
    if (node.returning.length > 0) {
      const returning = node.returning.map((r) => throughRows(r, node.table))
      const prefix = node.type === "update" ? "INSERTED" : "DELETED"
      parts.push(this.line("OUTPUT"), this._outputCols(returning, prefix, node.table))
    }
    return this.joinClauses(parts)
  }

  /**
   * An upsert is a MERGE of the rows into the target. HOLDLOCK keeps another session from
   * inserting the key between the match and the insert. With `doNothing()` the first row of each
   * key is kept, because a MERGE does not see the rows it has inserted.
   */
  #printUpsert(node: InsertNode, conflict: OnConflictNode): string {
    if (conflict.constraint !== undefined) this.requires("ON_CONFLICT_CONSTRAINT")
    if (conflict.targetWhere !== undefined) {
      throw unsupportedForm(this.info, "onConflict(columns, { where })", ["pg", "sqlite"])
    }
    if (node.defaultValues) {
      throw unsupportedForm(
        this.info,
        "defaultValues() with onConflict() (a MERGE has no row to match; give the values)",
        ["pg", "sqlite"],
      )
    }
    if (node.columns.length === 0) {
      throw new InvalidNodeError("An upsert on SQL Server needs the list of insert columns.")
    }
    const rows = node.source ? undefined : node.values.length
    const keys = mergeKeys(conflict, node.columns, rows !== 1)
    if (keys.length === 0) return this.printInsert({ ...node, onConflict: undefined })

    const target = node.table.alias ?? node.table.name
    let alias = "src"
    while ([node.table.name, target].some((n) => n.toLowerCase() === alias)) alias += "_"
    const at = (table: string, column: string): string =>
      `${quoteIdentifier(table, this.dialect)}.${quoteIdentifier(column, this.dialect)}`
    const list = node.columns.map((c) => quoteIdentifier(c, this.dialect)).join(", ")

    const source = node.source
    const ctes = [
      ...node.ctes,
      ...(source === undefined ? [] : source.setOp ? collectSetOperationCtes(source) : source.ctes),
    ]
    this.#ctes = new Set([...this.#ctes, ...ctes.map((c) => c.name)])
    const parts: string[] = []
    if (ctes.length > 0) parts.push(this.printCTEs(ctes))
    parts.push(
      this.line("MERGE INTO"),
      this.printTableRef({ ...node.table, alias: undefined }),
      "WITH (HOLDLOCK)",
    )
    if (node.table.alias !== undefined) parts.push("AS", quoteAlias(node.table.alias, this.dialect))
    parts.push(
      this.line("USING"),
      this.#upsertRows(node, conflict.action === "nothing" && rows !== 1 ? keys[0] : undefined),
      `AS ${quoteAlias(alias, this.dialect)} (${list})`,
    )

    const matches = keys.map((key) => {
      const terms = key.map((c) => `${at(target, c)} = ${at(alias, c)}`).join(" AND ")
      return key.length > 1 && keys.length > 1 ? `(${terms})` : terms
    })
    parts.push(this.line(`ON (${matches.join(" OR ")})`))

    if (conflict.action !== "nothing") {
      const excluded = new ExcludedRefs((ref) => {
        if (!node.columns.includes(ref.column)) {
          throw new InvalidQueryError(
            `excluded.${ref.column} is not in the insert: on SQL Server only an inserted column can be read.`,
          )
        }
        return Object.freeze({ ...ref, table: alias })
      }, target)
      parts.push(this.line("WHEN MATCHED"))
      if (conflict.where) {
        parts.push("AND", this.printPredicate(excluded.visitExpression(conflict.where)))
      }
      const sets = conflict.action.set.map(
        (s) =>
          `${quoteIdentifier(s.column, this.dialect)} = ${this.printExpression(excluded.visitExpression(s.value))}`,
      )
      parts.push("THEN UPDATE SET", sets.join(", "))
    }
    const values = node.columns.map((c) => at(alias, c)).join(", ")
    parts.push(this.line(`WHEN NOT MATCHED THEN INSERT (${list}) VALUES (${values})`))
    if (node.returning.length > 0) {
      parts.push(this.line("OUTPUT"), this._mergeOutputCols(node.returning, node.table))
    }
    return `${this.joinClauses(parts)};`
  }

  #upsertRows(node: InsertNode, firstOf: readonly string[] | undefined): string {
    const quote = (name: string): string => quoteIdentifier(name, this.dialect)
    const columns = node.columns.map(quote)
    let rows: string
    let order = "(SELECT NULL)"
    if (node.source) {
      const { orderBy } = node.source
      if (firstOf !== undefined && orderBy.length > 0) {
        throw unsupportedForm(
          this.info,
          "fromSelect() with ORDER BY and doNothing() (the order of the rows is lost in a MERGE, so the first row of a key is not known; remove orderBy())",
          ["pg", "sqlite"],
        )
      }
      const select = withoutCtes(node.source)
      const ordered = cutsRows(select) || hasDistinctOn(select)
      rows = this.nested(ordered ? select : { ...select, orderBy: [] })
      if (firstOf === undefined) return rows
    } else {
      const cells = node.values.map((row) =>
        row.map((v) => {
          if (v.type === "raw" && v.sql === "DEFAULT") {
            throw unsupportedForm(
              this.info,
              "a value left to its DEFAULT with onConflict() (a MERGE source has no DEFAULT; give every row the same columns)",
              ["pg", "mysql", "mariadb"],
            )
          }
          return this.printExpression(v)
        }),
      )
      const numbered = firstOf === undefined ? cells : cells.map((row, i) => [String(i), ...row])
      rows = `(VALUES ${numbered.map((row) => `(${row.join(", ")})`).join(", ")})`
      if (firstOf === undefined) return rows
      columns.unshift(quote("sumak_i"))
      order = quote("sumak_i")
    }
    const inserted = node.columns.map(quote).join(", ")
    const key = firstOf.map(quote).join(", ")
    return (
      `(SELECT ${inserted} FROM (SELECT ${inserted}, ROW_NUMBER() OVER (PARTITION BY ${key} ORDER BY ${order}) AS [sumak_rn] ` +
      `FROM ${rows} AS [sumak_v] (${columns.join(", ")})) AS [sumak_d] WHERE [sumak_rn] = 1)`
    )
  }

  /**
   * Render a RETURNING list as MSSQL `OUTPUT` columns under the given
   * pseudo-table (`INSERTED` or `DELETED`). Column refs of the target
   * (unqualified or qualified by the target's name or alias) get the
   * pseudo-table prefix wherever they sit in the expression; refs to other
   * tables of a joined UPDATE / DELETE keep their qualifier. Params and
   * literals are never prefixed. A ref that already names `INSERTED` /
   * `DELETED` passes through, and a star of the target maps to
   * `INSERTED.*` (`INSERTED.[orders].*` is a parse error).
   */
  private _outputCols(
    returning: readonly ExpressionNode[],
    prefix: "INSERTED" | "DELETED",
    target: TableRefNode,
  ): string {
    const name = target.alias ?? target.name
    return this.#printOutput(returning, prefix, name, (r) =>
      r.table === undefined || r.table === name || this._isPseudoTablePrefix(r.table)
        ? `${prefix}.*`
        : this.printExpression(r),
    )
  }

  /**
   * `OUTPUT` projection for MERGE: both pseudo-tables are in scope. Target
   * column refs default to `INSERTED.` (the post-action row); an explicit
   * `DELETED` qualifier selects the pre-action row, and source columns keep
   * their alias.
   */
  private _mergeOutputCols(returning: readonly ExpressionNode[], target: TableRefNode): string {
    const name = target.alias ?? target.name
    return this.#printOutput(returning, "INSERTED", name, (r) => {
      if (this._isPseudoTablePrefix(r.table)) return `${r.table!.toUpperCase()}.*`
      return r.table === undefined || r.table === name ? "INSERTED.*" : this.printExpression(r)
    })
  }

  /**
   * True when a table qualifier names one of MSSQL's MERGE/OUTPUT
   * pseudo-tables (`inserted` / `deleted`, case-insensitive). Used to
   * suppress the automatic INSERTED-prefix injection when the user
   * has already specified the pseudo-table on the column ref.
   */
  private _isPseudoTablePrefix(table: string | undefined): boolean {
    if (!table) return false
    const upper = table.toUpperCase()
    return upper === "INSERTED" || upper === "DELETED"
  }

  protected override printHelper(
    node: FunctionCallNode,
    helper: FunctionHelper,
  ): string | undefined {
    switch (helper) {
      case "left":
      case "right":
        return this.printNamed(node, helper.toUpperCase())
      case "repeat":
        return this.printNamed(node, "REPLICATE")
      case "trunc":
        return this.printNamed(node, "ROUND", [...node.args, { type: "literal", value: 1 }])
      case "atan2":
        return this.printNamed(node, "ATN2")
      case "dateDiffDay":
      case "dateDiffMonth":
      case "dateDiffYear": {
        const unit = helper.slice("dateDiff".length).toLowerCase()
        return `DATEDIFF(${unit}, ${node.args.map((arg) => this.printExpression(arg)).join(", ")})`
      }
    }
    return undefined
  }

  protected override printFullTextSearch(node: FullTextSearchNode): string {
    if (node.mode === "web") this.requires("FTS_WEB_QUERY")
    const cols = node.columns.map((c) => this.printExpression(c)).join(", ")
    const query = this.printExpression(node.query)
    const fn = node.mode === "natural" ? "FREETEXT" : "CONTAINS"
    let result = `${fn}((${cols}), ${query})`
    if (node.alias) {
      result += ` AS ${quoteAlias(node.alias, this.dialect)}`
    }
    return result
  }

  /**
   * SQL Server has no `NULLS FIRST / LAST`: the position it does not use
   * by itself is a `CASE` key in front.
   */
  protected override printOrderBy(node: OrderByNode): string {
    if (!needsNullKey(node)) return super.printOrderBy({ ...node, nulls: undefined })
    if (node.expr.type === "literal") throw ordinalNullKey("mssql")
    if (isCondition(node.expr)) {
      throw unsupportedForm(
        this.info,
        "NULLS FIRST/LAST on a condition (SQL Server has no boolean value, so an unknown one sorts as false)",
        ["pg", "mysql", "mariadb", "sqlite"],
      )
    }
    assertRepeatable(node.expr, "A sort key with NULLS FIRST/LAST")
    const isNull = `CASE WHEN ${this.printExpression(node.expr)} IS NULL THEN 1 ELSE 0 END${node.direction === "DESC" ? " DESC" : ""}`
    return `${isNull}, ${this.printExpression(node.expr)} ${node.direction}`
  }

  /**
   * MSSQL has no `IS [NOT] DISTINCT FROM` pre-2022; callers can rewrite it
   * via `CASE WHEN ... IS NULL THEN ...`. `ILIKE` becomes `LIKE` on both
   * sides lower-cased, and a comparison of tuples becomes one of their elements.
   */
  protected override printBinaryOp(node: BinaryOpNode): string {
    if (node.op === "IS DISTINCT FROM" || node.op === "IS NOT DISTINCT FROM") {
      throw this.lacks("IS_DISTINCT_FROM", node.op)
    }
    if (node.op === "ILIKE" || node.op === "NOT ILIKE") {
      return super.printBinaryOp(lowerBothSides(node, "mssql"))
    }
    if (node.left.type === "tuple" || node.right.type === "tuple") {
      return this.#printRowComparison(node.op, rowPairs(node.left, node.right))
    }
    return super.printBinaryOp(node)
  }

  /** SQL Server has no row values: a tuple stands only in a comparison, which is written out. */
  protected override printTuple(node: TupleNode): string {
    if (this.#groupingItem) return super.printTuple(node)
    throw unsupportedForm(
      this.info,
      "a tuple outside a comparison (=, <>, <, <=, >, >=, IN) with another tuple",
      ["pg"],
    )
  }

  protected override printIn(node: InNode): string {
    if (node.expr.type !== "tuple") return super.printIn(node)
    if (!Array.isArray(node.values)) {
      throw unsupportedForm(
        this.info,
        "a tuple IN a subquery (use EXISTS with a correlated condition)",
        ["pg", "mysql", "mariadb", "sqlite"],
      )
    }
    const { expr, values } = node
    if (values.length === 0) return super.printIn(node)
    if (values.length > 1) {
      for (const element of expr.elements) assertRepeatable(element, "A tuple element before IN")
    }
    const any = values.map((v) => this.#printRowComparison("=", rowPairs(expr, v))).join(" OR ")
    const matches = values.length > 1 ? `(${any})` : any
    return node.negated ? `(NOT ${matches})` : matches
  }

  #printRowComparison(op: string, pairs: readonly RowPair[]): string {
    for (const element of pairs.flat()) {
      if (isCondition(element)) {
        throw unsupportedForm(
          this.info,
          "a condition as a tuple element (SQL Server has no boolean value)",
          ["pg", "mysql", "mariadb", "sqlite"],
        )
      }
    }
    const compare = ([left, right]: RowPair, by: string): string =>
      `${this.printExpression(left)} ${by} ${this.printExpression(right)}`
    if (op === "=") return `(${pairs.map((p) => compare(p, "=")).join(" AND ")})`
    if (op === "<>" || op === "!=") return `(${pairs.map((p) => compare(p, "<>")).join(" OR ")})`
    if (!ORDER_OPS.has(op)) {
      throw unsupportedForm(this.info, `${op} on tuples`, ["pg"])
    }
    const strict = op.charAt(0)
    const from = (i: number): string => {
      const pair = pairs[i]!
      if (i === pairs.length - 1) return compare(pair, op)
      for (const element of pair) assertRepeatable(element, "A tuple element before the last")
      const first = compare(pair, strict)
      const tie = compare(pair, "=")
      const rest = from(i + 1)
      return `(${first} OR (${tie} AND ${rest}))`
    }
    return pairs.length === 1 ? `(${from(0)})` : from(0)
  }

  /**
   * SQL Server does not support `<agg> FILTER (WHERE ...)`: the condition
   * becomes a `CASE` in the argument. Functions T-SQL spells differently
   * print its form; the ones with no exact equivalent are refused by
   * `FUNCTION_FEATURES` before this runs.
   */
  protected override printDialectFunction(
    node: FunctionCallNode,
    upper: string,
  ): string | undefined {
    // `mergeActionMssql()` produces a function_call with a sentinel
    // name; it becomes SQL Server's `$action` pseudo-column (no
    // parens — it's a positional marker the MERGE OUTPUT clause expands).
    if (node.name === MSSQL_ACTION_FUNCTION_NAME) {
      return this.withAlias(node, "$action")
    }
    if (node.isPositionCall) {
      return this.printCallBody({ ...node, name: "CHARINDEX", isPositionCall: false })
    }
    if (node.filter) return this.printFunctionCall(withFilterAsCase(node, "mssql"))
    // SQL Server's `JSON_VALUE` always returns nvarchar(4000); it has
    // no `RETURNING <type>` clause and the parser rejects it.
    if (node.returningType !== undefined) {
      throw this.lacks("JSON_RETURNING_CLAUSE")
    }
    if (node.extractField !== undefined) return this.printMssqlExtract(node)
    switch (upper) {
      // LEN ignores trailing spaces; LENGTH has no T-SQL spelling.
      case "LENGTH":
        return this.printCallBody({ ...node, name: "LEN" })
      case "CEIL":
        return this.printCallBody({ ...node, name: "CEILING" })
      case "GENERATE_SERIES":
        throw unsupportedForm(
          this.info,
          "generateSeries() as a value (name its column with .as(alias, [column]) and select from it)",
          ["pg"],
        )
      case "NOW":
        return this.withAlias(node, "CURRENT_TIMESTAMP")
      case "SUBSTRING":
        // T-SQL requires the length argument; the largest int reads to the end.
        return node.args.length === 2
          ? this.printCallBody({
              ...node,
              args: [...node.args, { type: "literal", value: 2147483647 }],
            })
          : undefined
      case "ROUND":
        return node.args.length === 1
          ? this.printCallBody({ ...node, args: [...node.args, { type: "literal", value: 0 }] })
          : undefined
      case "STDDEV":
      case "STDDEV_SAMP":
        return this.printCallBody({ ...node, name: "STDEV" })
      case "STDDEV_POP":
        return this.printCallBody({ ...node, name: "STDEVP" })
      case "VARIANCE":
      case "VAR_SAMP":
        return this.printCallBody({ ...node, name: "VAR" })
      case "VAR_POP":
        return this.printCallBody({ ...node, name: "VARP" })
      // The builder's log(x) is base 10; T-SQL's LOG(x) is the natural log and has no LN.
      case "LOG":
        return node.args.length === 1 ? this.printCallBody({ ...node, name: "LOG10" }) : undefined
      case "LN":
        return this.printCallBody({ ...node, name: "LOG" })
      case "JSON_EXISTS": {
        const [doc, path] = node.args
        if (!doc || !path || node.args.length !== 2) {
          throw new InvalidExpressionError(
            "JSON_EXISTS requires exactly two arguments (document, path)",
          )
        }
        return this.withAlias(
          node,
          `(JSON_PATH_EXISTS(${this.printExpression(doc)}, ${this.printExpression(path)}) = 1)`,
        )
      }
      case "JSON_BUILD_OBJECT": {
        const pairs: string[] = []
        for (let i = 0; i < node.args.length; i += 2) {
          const key = node.args[i]
          const value = node.args[i + 1]
          if (!key || !value)
            throw new InvalidExpressionError("JSON_BUILD_OBJECT requires key/value pairs")
          if (
            value.type === "json_access" &&
            (value.operator === "->" || value.operator === "#>")
          ) {
            throw unsupportedForm(
              this.info,
              "JSON from .at() or .atPath() in JSON_BUILD_OBJECT (JSON_OBJECT would write it as a string; use .text() for a scalar, or select the value on its own)",
              ["pg", "mysql", "sqlite"],
            )
          }
          pairs.push(`${this.printExpression(key)}: ${this.printExpression(value)}`)
        }
        return this.withAlias(node, `JSON_OBJECT(${pairs.join(", ")})`)
      }
      case "STRING_AGG": {
        if (node.distinct) {
          throw unsupportedForm(this.info, "STRING_AGG(DISTINCT …)", ["pg", "mysql", "mariadb"])
        }
        const args = node.args.map((a, i) =>
          i === 1 ? this.#printSeparator(a) : this.printExpression(a),
        )
        let result = `STRING_AGG(${args.join(", ")})`
        if (node.orderBy && node.orderBy.length > 0) {
          result += ` WITHIN GROUP (ORDER BY ${node.orderBy.map((o) => this.printOrderBy(o)).join(", ")})`
        }
        return this.withAlias(node, result)
      }
      case "DATE_TRUNC":
        return this.printDateTrunc(node)
      case "CURRENT_DATE":
        return node.args.length === 0
          ? this.withAlias(node, "CAST(CURRENT_TIMESTAMP AS date)")
          : undefined
      case "CURRENT_TIME":
      case "LOCALTIME":
        return node.args.length === 0
          ? this.withAlias(node, "CAST(CURRENT_TIMESTAMP AS time)")
          : undefined
      case "LOCALTIMESTAMP":
        return node.args.length === 0 ? this.withAlias(node, "CURRENT_TIMESTAMP") : undefined
    }
    return undefined
  }

  /** SQL Server refuses an N'…' separator for a varchar argument, and takes '…' for both types. */
  #printSeparator(node: ExpressionNode): string {
    const plain =
      node.type === "literal" && typeof node.value === "string" && /^[\x20-\x7e]*$/.test(node.value)
    return plain ? this.printExpression(node).replace(/^N/, "") : this.printExpression(node)
  }

  /**
   * `EXTRACT` becomes `DATEPART`. WEEK is the ISO week, DOW and ISODOW are
   * computed from `@@DATEFIRST` so they do not depend on the session's first
   * weekday. The other fields are refused. SECOND is the whole second (PG's
   * includes the fraction).
   */
  private printMssqlExtract(node: FunctionCallNode): string {
    const field = node.extractField!
    const arg = node.args[0]
    if (!arg) throw new InvalidExpressionError("EXTRACT requires exactly one expression argument")
    const x = (): string => this.printExpression(arg)
    switch (field) {
      case "YEAR":
      case "QUARTER":
      case "MONTH":
      case "DAY":
      case "HOUR":
      case "MINUTE":
      case "SECOND":
        return this.withAlias(node, `DATEPART(${field.toLowerCase()}, ${x()})`)
      case "WEEK":
        return this.withAlias(node, `DATEPART(iso_week, ${x()})`)
      case "DOY":
        return this.withAlias(node, `DATEPART(dayofyear, ${x()})`)
      case "DOW":
        return this.withAlias(node, `((DATEPART(weekday, ${x()}) + @@DATEFIRST - 1) % 7)`)
      case "ISODOW":
        return this.withAlias(node, `(((DATEPART(weekday, ${x()}) + @@DATEFIRST - 2) % 7) + 1)`)
    }
    throw this.unsupportedExtract(field)
  }

  /**
   * `DATE_TRUNC('unit', ts)` → SQL Server 2022 `DATETRUNC(unit, ts)`. PG's
   * Monday-based `week` is `iso_week`; the units PG has and T-SQL lacks
   * (decade, century, …) are refused.
   */
  private printDateTrunc(node: FunctionCallNode): string {
    const [unitArg, ts] = node.args
    if (!unitArg || !ts || unitArg.type !== "literal" || typeof unitArg.value !== "string") {
      throw new InvalidExpressionError("DATE_TRUNC requires a unit literal and a timestamp")
    }
    const unit = DATETRUNC_UNITS[unitArg.value.toLowerCase()]
    if (unit === undefined) {
      throw unsupportedForm(this.info, `DATE_TRUNC('${unitArg.value}', …)`, ["pg"])
    }
    return this.withAlias(node, `DATETRUNC(${unit}, ${this.printExpression(ts)})`)
  }

  /**
   * `ISJSON(x)` is 0 for a string, a number, a boolean and `null`. SQL Server 2022 takes a kind;
   * before it, `x` is one JSON value exactly when it stands both as an array element and as a member.
   */
  protected override printIsJson(node: IsJsonNode): string {
    const kind = node.kind ?? "value"
    if (kind !== "value") this.requires("IS_JSON_KIND")
    const tested = this.printExpression(node.expr)
    const call = this.supports("IS_JSON_KIND")
      ? `ISJSON(${tested}, ${kind.toUpperCase()})`
      : `ISJSON(REPLACE(CAST(N'[[~],{"k":~}]' AS nvarchar(max)), N'~', ${tested}))`
    return `(${call} = ${node.negated ? 0 : 1})`
  }

  /** MSSQL has no `ARRAY[...]` literal syntax. */
  protected override printArrayExpr(_node: ArrayExprNode): string {
    throw this.lacks("ARRAY_LITERALS", undefined, "Use OPENJSON, or a table of values.")
  }

  /** SQL Server takes `ANY` / `ALL` over a subquery only, not over an array or a bound parameter. */
  protected override printQuantified(node: QuantifiedExprNode): string {
    if (node.operand.type !== "subquery") {
      this.requires("QUANTIFIED_ARRAY")
    }
    return super.printQuantified(node)
  }

  /**
   * MSSQL: `DATEADD(<datepart>, <number>, <date>)`. T-SQL has no
   * `DATESUB` — the convention is to pass a negative `number` to
   * `DATEADD` for the subtraction case. The datepart is an
   * identifier (not a string literal); the closed `DateIntervalUnit`
   * enum already constrains it to the dialect-recognised set.
   */
  protected override printDateInterval(node: DateIntervalNode): string {
    const inner = `DATEADD(${node.unit}, ${node.amount}, ${this.printExpression(node.expr)})`
    return node.alias ? `${inner} AS ${quoteAlias(node.alias, this.dialect)}` : inner
  }

  /**
   * MSSQL's MERGE has an `OUTPUT` clause for the same purpose as PG's
   * `RETURNING` — the AST stores both via `MergeNode.returning`. At
   * print time we rewrite the tail: PG emits `RETURNING <cols>`, MSSQL
   * emits `OUTPUT <cols>` with the `INSERTED` / `DELETED` pseudo-tables
   * the dialect requires.
   *
   * Pseudo-table conventions: bare column refs (`col("id")`) default
   * to `INSERTED.id` (the post-action row). Users who want the
   * pre-action row pass `col("id", "DELETED")`. The `$action` token
   * (`'INSERT' | 'UPDATE' | 'DELETE'`) is produced by the dedicated
   * `mergeActionMssql()` builder helper — distinct from PG's
   * `mergeAction()` because the two compile to different syntax
   * (`MERGE_ACTION()` is a function, `$action` is a pseudo-column).
   *
   * Positioning: SQL Server's grammar puts `OUTPUT` between the last
   * `WHEN` clause and the mandatory closing semicolon — we emit
   * everything up to and including the WHENs via the base printer,
   * then append `OUTPUT <cols>` and the `;` SQL Server requires.
   */
  protected override printMerge(node: MergeNode): string {
    if (node.returning.length === 0) {
      return `${super.printMerge(node)};`
    }
    this.requires("MERGE_RETURNING")
    // Print the rest of the statement via the base printer with an
    // empty returning slot, then append the MSSQL-flavored OUTPUT
    // tail. This keeps the base printer the single source of truth
    // for the MERGE skeleton (target / source / ON / WHENs / CTEs)
    // and avoids duplicating that logic.
    const baseSql = super.printMerge({ ...node, returning: [] })
    const output = this.line(`OUTPUT ${this._mergeOutputCols(node.returning, node.target)};`)
    return this.joinClauses([baseSql, output])
  }
}
