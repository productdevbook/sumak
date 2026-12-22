import { checkTableHints, checkTableSample } from "../ast/hints.ts"
import type { TableHints, TableSample } from "../ast/hints.ts"
import type {
  AliasedExprNode,
  ArrayExprNode,
  ASTNode,
  BetweenNode,
  BinaryOpNode,
  CallRules,
  CaseNode,
  CastNode,
  CollateNode,
  ColumnRefNode,
  CTENode,
  DateIntervalNode,
  DeleteNode,
  ExistsNode,
  ExplainNode,
  ExpressionNode,
  FrameBound,
  FrameSpec,
  FunctionCallNode,
  FunctionHelper,
  InNode,
  InsertNode,
  IsJsonNode,
  IsNullNode,
  JoinNode,
  JsonAccessNode,
  JsonFromNode,
  JsonOutput,
  JsonShape,
  LiteralNode,
  NamedWindow,
  OnConflictNode,
  OrderByNode,
  ParamNode,
  QuantifiedExprNode,
  RawNode,
  SelectNode,
  SourceNode,
  StarNode,
  SubqueryNode,
  TableFunctionNode,
  TableRefNode,
  TupleNode,
  UnaryOpNode,
  UpdateNode,
  ValuesClauseNode,
  WindowFunctionNode,
} from "../ast/nodes.ts"
import type {
  FullTextSearchNode,
  GroupingExprNode,
  MergeNode,
  MergeWhenMatched,
  MergeWhenNotMatched,
  MergeWhenNotMatchedBySource,
} from "../ast/nodes.ts"
import { assertConstantTarget } from "../ast/parameterless.ts"
import { isPlaceholder } from "../builder/compiled.ts"
import { assertFeature, unsupportedFeature, unsupportedForm } from "../dialect/features.ts"
import type { DialectLike } from "../dialect/types.ts"
import type { Engine } from "../dialect/version.ts"
import {
  InvalidExpressionError,
  InvalidNodeError,
  InternalError,
  UnsafeInputError,
  assertNever,
} from "../errors.ts"
import type { UnsupportedDialectFeatureError } from "../errors.ts"
import { LateValue } from "../plugin/late-bound.ts"
import { arrayParam, encodeParam } from "../schema/codec.ts"
import type { Codec } from "../schema/codec.ts"
import type { CompiledQuery, ParamType, SetOperator, SQLDialect } from "../types.ts"
import { bindParam } from "../utils/bind.ts"
import type { Bound } from "../utils/bind.ts"
import { quoteAlias, quoteIdentifier, quoteTableRef } from "../utils/identifier.ts"
import { jsonElementSql } from "../utils/json-element.ts"
import { assertValuesRows } from "../utils/limits.ts"
import { formatParam } from "../utils/param.ts"
import { quote } from "../utils/quote.ts"
import { hasParamSentinel, resolveRawSentinels } from "../utils/raw-sentinel.ts"
import {
  collationName,
  quoteStringLiteral,
  validateDataType,
  validateFunctionName,
  validateOperator,
} from "../utils/security.ts"
import { castTypeFor, isJsonType } from "./cast-types.ts"
import { debugLiteral } from "./debug-literal.ts"
import {
  FUNCTION_FEATURES,
  HELPER_FEATURES,
  NILADIC_FUNCTIONS,
  STANDARD_FUNCTIONS,
  TABLE_FUNCTION_FEATURES,
  WINDOW_ONLY_FUNCTIONS,
} from "./function-tables.ts"
import { ORDINAL, withOrdinal } from "./json-from.ts"
import { assertTies } from "./ranked-select.ts"
import { rowCountParam } from "./row-count.ts"
import type { RowCountKind } from "./row-count.ts"
import {
  collectSetOperationCtes,
  hasDistinctOn,
  hasPagination,
  setOperations,
  setOperatorLevel,
  withoutCtes,
} from "./set-operation.ts"
import type { Printer, PrintOptions } from "./types.ts"

/** @internal */
export class BasePrinter implements Printer {
  protected params: unknown[] = []
  protected paramTypes: (ParamType | undefined)[] = []
  visibleParams: Set<number> | undefined
  bound: ParamNode[] | undefined
  protected dialect: SQLDialect
  protected info: DialectLike
  /**
   * Tracks whether we're currently rendering the `fn` half of a
   * `window_function` node. Lets `printFunctionCall` throw when a
   * window-only function (ROW_NUMBER, LAG, …) is emitted outside an
   * OVER clause, but accept the same function inside one.
   */
  protected insideOver = false
  /** Values are written into the text as literals instead of being bound. */
  protected inline = false
  protected depth = 0
  #pretty = false

  constructor(dialect: SQLDialect, info?: DialectLike) {
    this.dialect = dialect
    this.info = info ?? dialect
  }

  protected get engine(): Engine {
    return typeof this.info === "string" ? this.info : this.info.engine
  }

  print(node: ASTNode, options?: PrintOptions): CompiledQuery {
    this.params = []
    this.paramTypes = []
    this.visibleParams = undefined
    if (this.bound !== undefined) this.bound = []
    this.inline = options?.inline === true
    this.#pretty = options?.pretty === true
    this.depth = 0
    const sql = this.printNode(node)
    const { params, paramTypes } = this
    return paramTypes.length === 0
      ? { sql, params }
      : { sql, params, paramTypes: params.map((_, i) => paramTypes[i]) }
  }

  /** A log may print the parameter bound last. */
  protected markVisible(): void {
    ;(this.visibleParams ??= new Set()).add(this.params.length - 1)
  }

  /** Starts `sql` on a line of its own in the pretty layout. */
  protected line(sql: string): string {
    return this.#pretty ? `\n${"  ".repeat(this.depth)}${sql}` : sql
  }

  /** Joins the clauses of a statement; one made by `line()` brings its own separator. */
  protected joinClauses(parts: readonly string[]): string {
    if (!this.#pretty) return parts.join(" ")
    let sql = (parts[0] ?? "").replace(/^\n */, "")
    for (const part of parts.slice(1)) sql += part.startsWith("\n") ? part : ` ${part}`
    return sql
  }

  /** `sql` with one more part, as `joinClauses` would put it. */
  protected append(sql: string, part: string): string {
    if (!this.#pretty) return sql === "" ? part : `${sql} ${part}`
    if (sql === "") return part.replace(/^\n */, "")
    return part.startsWith("\n") ? sql + part : `${sql} ${part}`
  }

  /** `sql` with the keyword of a clause on a line of its own and what follows it. */
  protected appendClause(sql: string, keyword: string, rest: string): string {
    return this.append(this.append(sql, this.line(keyword)), rest)
  }

  /** The items printed as expressions, separated by commas. */
  protected printList(items: readonly ExpressionNode[]): string {
    let sql = ""
    for (let i = 0; i < items.length; i++) {
      const item = this.printExpression(items[i])
      sql = i === 0 ? item : `${sql}, ${item}`
    }
    return sql
  }

  #outputs(items: readonly ExpressionNode[]): string {
    let sql = ""
    for (let i = 0; i < items.length; i++) {
      const item = this.printOutput(items[i])
      sql = i === 0 ? item : `${sql}, ${item}`
    }
    return sql
  }

  /** `(sql)`, for text that was printed one level deeper. */
  protected wrap(sql: string): string {
    if (!this.#pretty) return `(${sql})`
    this.depth++
    const inner = this.line(sql)
    this.depth--
    return `(${inner}${this.line(")")}`
  }

  protected deeper(print: () => string): string {
    this.depth++
    try {
      return print()
    } finally {
      this.depth--
    }
  }

  /** A SELECT in parentheses. */
  protected nested(query: SelectNode): string {
    return this.wrap(this.deeper(() => this.printSelect(query)))
  }

  protected printNode(node: ASTNode): string {
    switch (node.type) {
      case "select":
        return this.printSelect(node)
      case "insert":
        return this.printInsert(node)
      case "update":
        return this.printUpdate(node)
      case "delete":
        return this.printDelete(node)
      case "merge":
        return this.printMerge(node)
      case "explain":
        return this.printExplain(node)
      case "column_ref":
      case "literal":
      case "binary_op":
      case "unary_op":
      case "function_call":
      case "param":
      case "raw":
      case "subquery":
      case "between":
      case "in":
      case "is_null":
      case "is_json":
      case "case":
      case "cast":
      case "collate":
      case "exists":
      case "star":
      case "json_access":
      case "array_expr":
      case "window_function":
      case "aliased_expr":
      case "full_text_search":
      case "tuple":
      case "quantified":
      case "grouping":
      case "date_interval":
      case "json_from":
        return this.printExpression(node)
      default:
        return assertNever(node, "BasePrinter.printNode")
    }
  }

  protected printPaging(node: SelectNode): string[] {
    assertTies(node)
    const parts: string[] = []
    if (node.withTies) {
      assertFeature(this.info, "FETCH_WITH_TIES")
      if (node.offset)
        parts.push(this.line(`OFFSET ${this.printRowCount(node.offset, "offset")} ROWS`))
      const fetch = node.offset ? "FETCH NEXT" : "FETCH FIRST"
      parts.push(this.line(`${fetch} ${this.printRowCount(node.limit!, "limit")} ROWS WITH TIES`))
      return parts
    }
    if (node.limit) parts.push(this.line("LIMIT"), this.printRowCount(node.limit, "limit"))
    if (node.offset) parts.push(this.line("OFFSET"), this.printRowCount(node.offset, "offset"))
    return parts
  }

  protected statementVerb(verb: string): string {
    return verb
  }

  protected printSelect(node: SelectNode): string {
    const ctes = node.setOp ? collectSetOperationCtes(node) : node.ctes
    let sql = ctes.length > 0 ? this.append("", this.printCTEs(ctes)) : ""
    this.depth += this.leftGroups(node)

    let body = this.append(node.setOp ? "" : sql, this.line(this.statementVerb("SELECT")))

    if (node.distinctOn && node.distinctOn.length > 0) {
      body += ` DISTINCT ON (${this.printList(node.distinctOn)})`
    } else if (node.distinct) {
      body += " DISTINCT"
    }

    body = this.appendSelectBody(body, node)

    // `WINDOW name AS (...)` lives between HAVING and ORDER BY in the
    // PG / MySQL / SQLite grammars (per SQL:2003). Skip it when empty so
    // existing inline-spec queries are unchanged.
    if (node.windows && node.windows.length > 0) {
      body = this.appendClause(body, "WINDOW", this.printNamedWindows(node.windows))
    }

    // SET OP ordering is tricky: in standard SQL, `ORDER BY / LIMIT / OFFSET`
    // on a `SELECT ... UNION SELECT` applies to the *combined* result and
    // must appear after the last SELECT, not between them. Emitting them
    // before the setOp produces a syntax error in PG/MySQL/SQLite.
    // Strategy: if a setOp is present, emit the right-hand SELECT first,
    // then the outer-query's ORDER BY/LIMIT/OFFSET.
    sql = node.setOp ? this.append(sql, this.line(this.printSetOperations(body, node))) : body
    if (node.orderBy.length > 0) {
      const terms = node.orderBy.map((o) => this.printOrderBy(o)).join(", ")
      sql = this.appendClause(sql, "ORDER BY", terms)
    }
    for (const part of this.printPaging(node)) sql = this.append(sql, part)

    if (node.lock) {
      sql = this.append(sql, this.line(this.printLockMode(node.lock.mode)))
      if (node.lock.of && node.lock.of.length > 0) {
        sql += ` OF ${node.lock.of.map((t) => quoteIdentifier(t, this.dialect)).join(", ")}`
      }
      if (node.lock.noWait) {
        sql += " NOWAIT"
      } else if (node.lock.skipLocked) {
        sql += " SKIP LOCKED"
      }
    }

    return sql
  }

  /** `sql` with the select list and the clauses from FROM to HAVING, which every dialect writes alike. */
  protected appendSelectBody(sql: string, node: SelectNode): string {
    let body = this.append(sql, node.columns.length === 0 ? "*" : this.#outputs(node.columns))

    if (node.from) body = this.appendClause(body, "FROM", this.printSource(node.from))

    for (const join of node.joins) body = this.append(body, this.line(this.printJoin(join)))

    if (node.where) body = this.appendClause(body, "WHERE", this.printPredicate(node.where))

    if (node.groupBy.length > 0) {
      body = this.appendClause(body, "GROUP BY", this.printGroupBy(node.groupBy))
    }

    if (node.having) body = this.appendClause(body, "HAVING", this.printPredicate(node.having))

    return body
  }

  /**
   * Prints `body` (the leftmost operand) combined with the operations of `node.setOp` in the order
   * they were applied. The left side is grouped whenever the operator level changes and a
   * right operand that is itself compound or paginated is grouped, so no engine's precedence
   * decides what a query means. `body` was printed `leftGroups` levels deep.
   */
  protected printSetOperations(body: string, node: SelectNode): string {
    let sql = body
    let previous: SetOperator | undefined
    for (const operation of setOperations(node)) {
      this.assertSetOperator(operation.op)
      if (previous !== undefined && setOperatorLevel(previous) !== setOperatorLevel(operation.op)) {
        this.depth--
        sql = this.groupSetOperand(sql)
      }
      const operand = this.line(this.printSetOperand(operation.query))
      sql = this.joinClauses([sql, this.line(operation.op), operand])
      previous = operation.op
    }
    return sql
  }

  /** How many times the left side of the set operations is grouped. */
  protected leftGroups(node: SelectNode): number {
    let groups = 0
    let previous: SetOperator | undefined
    for (const { op } of node.setOp ? setOperations(node) : []) {
      if (previous !== undefined && setOperatorLevel(previous) !== setOperatorLevel(op)) groups++
      previous = op
    }
    return groups
  }

  protected assertSetOperator(op: SetOperator): void {
    if (op === "INTERSECT ALL") assertFeature(this.info, "INTERSECT_ALL")
    if (op === "EXCEPT ALL") assertFeature(this.info, "EXCEPT_ALL")
  }

  protected groupSetOperand(sql: string): string {
    return this.wrap(sql)
  }

  protected printSetOperand(query: SelectNode): string {
    if (this.dialect !== "pg" && hasDistinctOn(query)) {
      throw unsupportedForm(
        this.info,
        "DISTINCT ON in a set operation (name the query with .as() and select from it)",
        ["pg"],
      )
    }
    const print = (): string => this.printSelect(withoutCtes(query))
    return query.setOp || hasPagination(query) ? this.groupSetOperand(this.deeper(print)) : print()
  }

  protected printGroupBy(items: readonly ExpressionNode[]): string {
    return this.printList(items)
  }

  /**
   * The rows as one array per column, so the text does not depend on how many there are. The
   * columns that hold one expression follow the arrays in the select list.
   */
  protected printUnnest(node: InsertNode): { columns: string[]; select: string } {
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

  protected printInsert(node: InsertNode): string {
    if (node.unnest !== undefined) assertFeature(this.info, "PG_ARRAY_FNS")
    if (node.onDuplicateKeyUpdate && node.onDuplicateKeyUpdate.length > 0) {
      assertFeature(this.info, "ON_DUPLICATE_KEY_UPDATE")
    }
    const parts: string[] = []

    if (node.ctes.length > 0) {
      parts.push(this.printCTEs(node.ctes))
    }

    const insertKeyword = node.insertMode ?? "INSERT"
    parts.push(
      this.line(`${this.statementVerb(insertKeyword)} INTO`),
      this.printTableRef(node.table),
    )

    const unnested = node.unnest === undefined ? undefined : this.printUnnest(node)
    const columns = unnested?.columns ?? node.columns
    if (columns.length > 0) {
      parts.push(`(${columns.map((c) => quoteIdentifier(c, this.dialect)).join(", ")})`)
    }

    // SQL:2003 `OVERRIDING { SYSTEM | USER } VALUE` sits between the
    // column list and the VALUES / SELECT source. The base printer
    // emits it unconditionally; dialect overrides gate availability
    // via the `INSERT_OVERRIDING` feature flag before super-calling.
    if (node.overriding) {
      parts.push(`OVERRIDING ${node.overriding} VALUE`)
    }

    if (node.defaultValues) {
      parts.push(this.line("DEFAULT VALUES"))
    } else if (unnested) {
      parts.push(this.line(unnested.select))
    } else if (node.source) {
      parts.push(this.line(this.printSelect(node.source)))
    } else {
      // Validate column/value dimensions upfront. A mismatch produces
      // cryptic driver errors ("INSERT has more target columns than
      // expressions") that point at the DB rather than the caller;
      // catching it at print time with both the column list and the
      // offending row index is much friendlier.
      if (node.columns.length > 0) {
        node.values.forEach((row, i) => {
          if (row.length !== node.columns.length) {
            throw new InvalidNodeError(
              `INSERT column / value count mismatch: ${node.columns.length} columns ` +
                `(${node.columns.join(", ")}) but row ${i} has ${row.length} value(s). ` +
                "Every row must provide exactly one value per column.",
            )
          }
        })
      }
      assertValuesRows(node.values.length, node, this.dialect)
      parts.push(this.line("VALUES"))
      let rows = ""
      for (const row of node.values) {
        const cells = this.printList(row)
        rows = rows === "" ? `(${cells})` : `${rows}, (${cells})`
      }
      parts.push(rows)
    }

    if (node.onConflict) {
      parts.push(this.line(this.printOnConflict(node.onConflict)))
    }

    if (node.returning.length > 0) {
      parts.push(this.line("RETURNING"), this.printReturning(node.returning))
    }

    return this.joinClauses(parts)
  }

  protected printOnConflict(node: OnConflictNode): string {
    const parts: string[] = ["ON CONFLICT"]

    if (node.constraint) {
      parts.push(`ON CONSTRAINT ${quoteIdentifier(node.constraint, this.dialect)}`)
    } else if (node.columns.length > 0) {
      parts.push(`(${node.columns.map((c) => quoteIdentifier(c, this.dialect)).join(", ")})`)
      if (node.targetWhere) {
        assertConstantTarget(node.targetWhere)
        parts.push("WHERE", this.printPredicate(node.targetWhere))
      }
    }

    if (node.action === "nothing") {
      parts.push("DO NOTHING")
    } else {
      parts.push("DO UPDATE SET")
      const sets = node.action.set.map(
        (s) => `${quoteIdentifier(s.column, this.dialect)} = ${this.printExpression(s.value)}`,
      )
      parts.push(sets.join(", "))
    }

    if (node.where) {
      parts.push("WHERE", this.printPredicate(node.where))
    }

    return parts.join(" ")
  }

  protected printUpdate(node: UpdateNode): string {
    const parts: string[] = []

    if (node.ctes.length > 0) {
      parts.push(this.printCTEs(node.ctes))
    }

    parts.push(
      this.line(this.statementVerb("UPDATE")),
      this.printTableRef(node.table),
      this.line("SET"),
    )

    const sets = node.set.map(
      (s) => `${quoteIdentifier(s.column, this.dialect)} = ${this.printExpression(s.value)}`,
    )
    parts.push(sets.join(", "))

    // PG `UPDATE ... FROM ... [JOIN ...] WHERE` requires FROM before JOINs.
    // MySQL's `UPDATE t JOIN ...` has no FROM. Emit FROM first when present,
    // then JOINs — the MySQL printer override handles its own form.
    if (node.from) {
      parts.push(this.line("FROM"), this.printSourceList(node.from, node.joins))
    } else {
      for (const join of node.joins) parts.push(this.line(this.printJoin(join)))
    }

    if (node.where) {
      parts.push(this.line("WHERE"), this.printPredicate(node.where))
    }

    if (node.orderBy && node.orderBy.length > 0) {
      parts.push(this.line("ORDER BY"), node.orderBy.map((o) => this.printOrderBy(o)).join(", "))
    }

    if (node.limit) {
      parts.push(this.line("LIMIT"), this.printRowCount(node.limit, "limit"))
    }

    if (node.returning.length > 0) {
      parts.push(this.line("RETURNING"), this.printReturning(node.returning))
    }

    return this.joinClauses(parts)
  }

  protected printDelete(node: DeleteNode): string {
    const parts: string[] = []

    if (node.ctes.length > 0) {
      parts.push(this.printCTEs(node.ctes))
    }

    parts.push(this.line(`${this.statementVerb("DELETE")} FROM`), this.printTableRef(node.table))

    if (node.using) {
      parts.push(this.line("USING"), this.printSourceList(node.using, node.joins))
    } else {
      for (const join of node.joins) parts.push(this.line(this.printJoin(join)))
    }

    if (node.where) {
      parts.push(this.line("WHERE"), this.printPredicate(node.where))
    }

    if (node.orderBy && node.orderBy.length > 0) {
      parts.push(this.line("ORDER BY"), node.orderBy.map((o) => this.printOrderBy(o)).join(", "))
    }

    if (node.limit) {
      parts.push(this.line("LIMIT"), this.printRowCount(node.limit, "limit"))
    }

    if (node.returning.length > 0) {
      parts.push(this.line("RETURNING"), this.printReturning(node.returning))
    }

    return this.joinClauses(parts)
  }

  /**
   * An output of a select list or RETURNING. A converted value has no name of its own, so it gets
   * the name of its column.
   */
  protected printOutput(node: ExpressionNode): string {
    const named =
      node.type === "column_ref" &&
      node.element !== undefined &&
      node.alias === undefined &&
      jsonElementSql(this.dialect, node.element, "", "") !== undefined
        ? { ...node, alias: node.column }
        : node
    return this.printExpression(named)
  }

  /** The sources of a write. A comma binds looser than JOIN, so with a real join each one is printed as a join. */
  protected printSourceList(first: SourceNode, joins: readonly JoinNode[]): string {
    return joins.every((j) => j.joinType === "CROSS")
      ? [first, ...joins.map((j) => j.table)].map((s) => this.printSource(s)).join(", ")
      : this.joinClauses([
          this.printSource(first),
          ...joins.map((j) => this.line(this.printJoin(j))),
        ])
  }

  /** An expression in a position that needs a truth value (WHERE, HAVING, ON, FILTER, CASE WHEN). */
  protected printPredicate(node: ExpressionNode): string {
    return this.printExpression(node)
  }

  protected printExpression(node: ExpressionNode): string {
    switch (node.type) {
      case "column_ref":
        return this.printColumnRef(node)
      case "literal":
        return this.printLiteral(node)
      case "binary_op":
        return this.printBinaryOp(node)
      case "unary_op":
        return this.printUnaryOp(node)
      case "function_call":
        return this.printFunctionCall(node)
      case "param":
        return this.printParam(node)
      case "raw":
        return this.printRaw(node)
      case "subquery":
        return this.printSubquery(node)
      case "between":
        return this.printBetween(node)
      case "in":
        return this.printIn(node)
      case "is_null":
        return this.printIsNull(node)
      case "is_json":
        return this.printIsJson(node)
      case "cast":
        return this.printCast(node)
      case "collate":
        return this.printCollate(node)
      case "exists":
        return this.printExists(node)
      case "star":
        return this.printStar(node)
      case "case":
        return this.printCase(node)
      case "json_access":
        return this.printJsonAccess(node)
      case "array_expr":
        return this.printArrayExpr(node)
      case "window_function":
        return this.printWindowFunction(node)
      case "aliased_expr":
        return this.printAliasedExpr(node)
      case "full_text_search":
        return this.printFullTextSearch(node)
      case "tuple":
        return this.printTuple(node)
      case "quantified":
        return this.printQuantified(node)
      case "grouping":
        return this.printGrouping(node)
      case "date_interval":
        return this.printDateInterval(node)
      case "json_from":
        return this.printJsonFrom(node)
      default:
        return assertNever(node, "BasePrinter.printExpression")
    }
  }

  /** The outputs of a `json_from`, which only the compile pipeline knows. */
  protected jsonOutputs(node: JsonFromNode): readonly JsonOutput[] {
    if (node.outputs === undefined) {
      throw new InvalidNodeError("a json_from node prints only through a sumak() instance")
    }
    return node.outputs
  }

  /** `(query) AS "sumak_t"`, where an ordered array query also numbers its rows as `sumak_o`. */
  protected printJsonRows(node: JsonFromNode, ordered: boolean): string {
    return this.printSubquery({
      type: "subquery",
      query: ordered ? withOrdinal(node.query) : node.query,
      alias: "sumak_t",
    })
  }

  protected jsonColumn(name: string): string {
    return `${quoteIdentifier("sumak_t", this.dialect)}.${quoteIdentifier(name, this.dialect)}`
  }

  /** `sql` as the JSON of `shape` holds it; `rebuilder` in query/json-shape.ts turns it back. */
  protected printJsonValue(shape: JsonShape, sql: string): string {
    switch (shape) {
      case "int64":
      case "numeric":
      case "text":
        return `${sql}::text`
      case "textArray":
        return `${sql}::text[]`
      case "binary":
        return `encode(${sql}, 'hex')`
      default:
        return sql
    }
  }

  protected printJsonFrom(node: JsonFromNode): string {
    const ordered = node.kind === "array" && node.query.orderBy.length > 0
    const row = quoteIdentifier("sumak_r", this.dialect)
    const items = this.jsonOutputs(node).map(({ name, shape }) => {
      const column = this.jsonColumn(name)
      const value = this.printJsonValue(shape, column)
      return value === column ? column : `${value} AS ${quoteIdentifier(name, this.dialect)}`
    })
    const order = ordered ? ` ORDER BY ${this.jsonColumn(ORDINAL)}` : ""
    const value =
      node.kind === "array" ? `coalesce(json_agg(${row}${order}), '[]')` : `to_json(${row})`
    return `(SELECT ${value} FROM ${this.printJsonRows(node, ordered)} CROSS JOIN LATERAL (SELECT ${items.join(", ")}) AS ${row})`
  }

  /**
   * `GROUPING SETS (...)`, `CUBE(...)`, `ROLLUP(...)`. PG / MSSQL
   * accept all three; SQLite has none of them; MySQL prints ROLLUP
   * as the `WITH ROLLUP` suffix (see its printGroupBy). Sets inside `GROUPING SETS` are parenthesised
   * tuples; CUBE and ROLLUP flatten to a single comma-separated
   * list. The builder guarantees at least one group and at least
   * one element per group for CUBE / ROLLUP; the empty tuple is
   * legal only inside `GROUPING SETS` as a "grand total".
   */
  protected printGrouping(node: GroupingExprNode): string {
    assertFeature(
      this.dialect,
      node.kind === "grouping_sets"
        ? "GROUPING_SETS"
        : node.kind === "cube"
          ? "GROUPING_CUBE"
          : "GROUPING_ROLLUP",
    )
    const keyword =
      node.kind === "grouping_sets" ? "GROUPING SETS" : node.kind === "cube" ? "CUBE" : "ROLLUP"
    if (node.kind === "grouping_sets") {
      const sets = node.sets
        .map((s) => `(${s.map((e) => this.printExpression(e)).join(", ")})`)
        .join(", ")
      return `${keyword} (${sets})`
    }
    // CUBE / ROLLUP take a single tuple. If the caller gave multiple
    // groups we flatten them — standard SQL only allows one list.
    const flat = node.sets.flat().map((e) => this.printExpression(e))
    return `${keyword} (${flat.join(", ")})`
  }

  /**
   * `<quantifier>(<operand>)`. Used in expressions like
   * `col = ANY(ARRAY[1,2,3])` or `col > ALL (SELECT ...)`. The
   * surrounding comparison operator is rendered by whatever binary
   * op wraps this node; we only emit the `ANY(...)` / `ALL(...)`
   * portion.
   *
   * Dialect gate: PG supports both subquery and array operands.
   * MySQL 8 supports the subquery form only. MSSQL and SQLite reject
   * both; feature-matrix enforcement lives in the dialect-specific
   * printer overrides.
   */
  protected printQuantified(node: QuantifiedExprNode): string {
    const inner = this.printExpression(node.operand as ExpressionNode)
    // Subquery operands come wrapped in parens from `printSubquery`;
    // array / param / raw operands need the parens here.
    const body = node.operand.type === "subquery" ? inner : `(${inner})`
    return `${node.quantifier} ${body}`
  }

  /**
   * Calendar-interval arithmetic — `expr ± N <unit>`. The base
   * implementation emits the PG / SQL-standard shape `(expr ± INTERVAL
   * 'N <unit>')`; dialect subclasses override this for their native
   * syntaxes (MySQL's `DATE_ADD`, MSSQL's `DATEADD`, SQLite's
   * `datetime`). The amount went through an integer check in the
   * builder, so we can embed it as a literal without injection risk.
   *
   * Negative amounts emit as `(expr - INTERVAL '7 days')` rather than
   * `(expr + INTERVAL '-7 days')` so the SQL reads naturally; both
   * shapes are equivalent on PG but the explicit `-` is the
   * idiomatic form. Unit is pluralized for readability (PG accepts
   * both singular and plural forms — `INTERVAL '1 day'` /
   * `INTERVAL '1 days'`).
   */
  protected printDateInterval(node: DateIntervalNode): string {
    const op = node.amount < 0 ? "-" : "+"
    const magnitude = Math.abs(node.amount)
    const unitPlural = `${node.unit}s`
    const inner = `(${this.printExpression(node.expr)} ${op} INTERVAL '${magnitude} ${unitPlural}')`
    return node.alias ? `${inner} AS ${quoteAlias(node.alias, this.dialect)}` : inner
  }

  protected printColumnRef(node: ColumnRefNode): string {
    let result = this.#columnName(node, node.column)
    if (node.element !== undefined) {
      result =
        jsonElementSql(this.dialect, node.element, result, this.#columnName(node, "type")) ?? result
    }

    if (node.alias) {
      result += ` AS ${quoteAlias(node.alias, this.dialect)}`
    }
    return result
  }

  #columnName(node: ColumnRefNode, column: string): string {
    const name = quoteIdentifier(column, this.dialect)
    return node.table ? `${quoteAlias(node.table, this.dialect)}.${name}` : name
  }

  protected printLiteral(node: LiteralNode): string {
    if (node.value === null) return "NULL"
    if (typeof node.value === "boolean") return node.value ? "TRUE" : "FALSE"
    if (typeof node.value === "number") return String(node.value)
    return quoteStringLiteral(String(node.value), this.dialect)
  }

  protected printBinaryOp(node: BinaryOpNode): string {
    if (node.op === "@>" || node.op === "<@" || node.op === "&&") {
      assertFeature(this.info, "ARRAY_CONTAINS_OPS")
    }
    // For same-op AND/OR chains, walk the left spine iteratively
    // instead of recursing through `printExpression` for each
    // intermediate `binary_op`. The output is byte-for-byte identical
    // to the recursive version — same parens shape, same param order
    // — so snapshots don't move. The win is saving N-1 visitor-switch
    // dispatches for an N-clause chain.
    //
    // **Param-order subtlety.** `printExpression` is impure — calling
    // it on a node pushes that node's `param` children onto
    // `this.params` in left-to-right traversal order, which fixes the
    // `$N` numbering. We MUST print the deepest-left operand first
    // (so its params get the lowest indices) and then the right
    // operands in left-to-right order. Pushing print results into an
    // array as we descend collects them right-to-left, which would
    // assign params in reverse and produce SQL whose `$N` placeholders
    // bind to the wrong values. Collect AST nodes during descent,
    // print after.
    if (node.op === "AND" || node.op === "OR") {
      const op = node.op
      const rightNodes: ExpressionNode[] = []
      let cur: ExpressionNode = node
      while (cur.type === "binary_op" && (cur as BinaryOpNode).op === op) {
        rightNodes.push((cur as BinaryOpNode).right)
        cur = (cur as BinaryOpNode).left
      }
      // `cur` is the deepest left operand. Print it first so its
      // params get the lowest indices.
      let result = this.printLogicalOperand(cur, op)
      // Right operands were pushed right-to-left as we descended;
      // iterate the array in reverse to print them left-to-right.
      for (let i = rightNodes.length - 1; i >= 0; i--) {
        const rightStr = this.printLogicalOperand(rightNodes[i]!, op)
        result = `(${result} ${op} ${rightStr})`
      }
      return result
    }
    const left = this.printExpression(node.left)
    const right = this.printExpression(node.right)
    const escape =
      node.escape === undefined ? "" : ` ESCAPE ${quoteStringLiteral(node.escape, this.dialect)}`
    return `(${left} ${node.op} ${right}${escape})`
  }

  protected printUnaryOp(node: UnaryOpNode): string {
    if (node.position === "postfix") {
      return `(${this.printExpression(node.operand)} ${node.op})`
    }
    return `(${node.op} ${this.printLogicalOperand(node.operand, node.op)})`
  }

  /** Raw SQL may hold an OR, which binds weaker than the AND or NOT around it. */
  private printLogicalOperand(node: ExpressionNode, op: string): string {
    const printed = this.printExpression(node)
    return node.type === "raw" && (op === "AND" || op === "NOT") ? `(${printed})` : printed
  }

  protected printFunctionCall(node: FunctionCallNode): string {
    validateFunctionName(node.name)
    const upper = node.name.toUpperCase()
    // Window-only functions (ROW_NUMBER, LAG, …) are meaningless without
    // an OVER clause — every dialect rejects them at runtime. Trap the
    // missing OVER at print time with a message that points at `over()`.
    if (!this.insideOver && WINDOW_ONLY_FUNCTIONS.has(upper)) {
      throw new InvalidExpressionError(
        `${upper} is a window function — it must be used with \`over(${node.name.toLowerCase()}(), w => …)\`. ` +
          "Bare calls emit invalid SQL on every dialect.",
      )
    }
    const gate = FUNCTION_FEATURES[upper]
    if (gate !== undefined) assertFeature(this.info, gate)
    if (upper === "GENERATE_SERIES") assertFeature(this.info, "GENERATE_SERIES_FN")
    if ((upper === "LTRIM" || upper === "RTRIM") && node.args.length > 1) {
      assertFeature(this.info, "TRIM_CHARS_ARG")
    }
    if (node.withinGroup && node.withinGroup.length > 0) {
      assertFeature(this.info, "ORDERED_SET_AGGREGATES")
    }
    if (node.helper !== undefined) {
      const needs = HELPER_FEATURES[node.helper]
      if (needs !== undefined) assertFeature(this.info, needs)
      const helperSql = this.printHelper(node, node.helper)
      if (helperSql !== undefined) return this.withAlias(node, helperSql)
    }
    if (node.rules !== undefined) return this.#printByRules(node, node.rules)
    const dialectSql = this.printDialectFunction(node, upper)
    if (dialectSql !== undefined) return dialectSql
    // SQL:92 niladic functions are spelled as keywords (no parentheses).
    // `CURRENT_TIMESTAMP()` is invalid on MSSQL and SQLite.
    if (NILADIC_FUNCTIONS.has(upper) && node.args.length === 0 && !node.filter) {
      return this.withAlias(node, upper)
    }
    // SQL standard `EXTRACT(<field> FROM <expr>)` — the field name sits
    // outside the argument list and uses the `FROM` keyword instead of
    // a comma, so the regular argument-printing path produces invalid
    // SQL. The field name went through an allowlist in the builder, so
    // it's safe to emit verbatim.
    if (node.extractField !== undefined) {
      assertFeature(this.info, "EXTRACT_FN")
      const exprArg = node.args[0]
      if (!exprArg) {
        throw new InvalidExpressionError("EXTRACT requires exactly one expression argument")
      }
      return this.withAlias(
        node,
        `EXTRACT(${node.extractField} FROM ${this.printExpression(exprArg)})`,
      )
    }
    // SQL standard `POSITION(<needle> IN <haystack>)` — the `IN` keyword
    // sits between the two arguments instead of a comma. SQLite and MSSQL
    // print their own function in `printDialectFunction`.
    if (node.isPositionCall) {
      const needleArg = node.args[0]
      const haystackArg = node.args[1]
      if (!needleArg || !haystackArg || node.args.length !== 2) {
        throw new InvalidExpressionError(
          "POSITION requires exactly two arguments (needle, haystack)",
        )
      }
      return this.withAlias(
        node,
        `POSITION(${this.printExpression(needleArg)} IN ${this.printExpression(haystackArg)})`,
      )
    }
    // SQL standard `OVERLAY(<target> PLACING <replacement> FROM <from>
    // [FOR <count>])` — uses `PLACING` / `FROM` / `FOR` keywords inside
    // the call instead of commas. Only PG has it (`OVERLAY_FN`).
    if (node.isOverlayCall) {
      assertFeature(this.info, "OVERLAY_FN")
      const targetArg = node.args[0]
      const replacementArg = node.args[1]
      const fromArg = node.args[2]
      if (!targetArg || !replacementArg || !fromArg) {
        throw new InvalidExpressionError(
          "OVERLAY requires at least three arguments (target, replacement, from)",
        )
      }
      const countArg = node.args[3]
      let ovResult = `OVERLAY(${this.printExpression(targetArg)} PLACING ${this.printExpression(replacementArg)} FROM ${this.printExpression(fromArg)}`
      if (countArg) {
        ovResult += ` FOR ${this.printExpression(countArg)}`
      }
      return this.withAlias(node, `${ovResult})`)
    }
    return this.printCallBody(node)
  }

  #printByRules(node: FunctionCallNode, rules: CallRules): string {
    assertFeature(this.info, rules.feature)
    let sql: string
    if (rules.operator === undefined) sql = this.printCallBody({ ...node, alias: undefined })
    else {
      validateOperator(rules.operator)
      const [left, right] = node.args
      if (left === undefined || right === undefined || node.args.length !== 2) {
        throw new InvalidExpressionError(`${node.name} takes exactly two arguments`)
      }
      sql = `(${this.printTight(left)} ${rules.operator} ${this.printTight(right)})`
    }
    if (rules.castTo !== undefined) {
      validateDataType(rules.castTo)
      sql = `CAST(${sql} AS ${rules.castTo})`
    }
    return this.withAlias(node, sql)
  }

  /**
   * Dialect hook run after the feature gates and before the generic
   * call. Return the SQL for a function the dialect spells differently
   * (or `undefined` to print it as written). Arguments must be printed in
   * the order they appear in the SQL so positional `?` parameters line up.
   */
  protected printDialectFunction(_node: FunctionCallNode, _upper: string): string | undefined {
    return undefined
  }

  /**
   * Dialect hook for a call one of sumak's own functions built: the SQL without its alias, or
   * `undefined` to print `name(args)`.
   */
  protected printHelper(_node: FunctionCallNode, _helper: FunctionHelper): string | undefined {
    return undefined
  }

  /** `name(args)` of a helper call under another name. */
  protected printNamed(
    node: FunctionCallNode,
    name: string,
    args: readonly ExpressionNode[] = node.args,
  ): string {
    return this.printCallBody({ ...node, name, args: [...args], alias: undefined })
  }

  /** An operand of `::`, `COLLATE` or an operator whose own text may end in a looser operator. */
  protected printTight(node: ExpressionNode): string {
    const sql = this.printExpression(node)
    return node.type === "json_access" || node.type === "raw" || node.type === "collate"
      ? `(${sql})`
      : sql
  }

  protected withAlias(node: { readonly alias?: string }, sql: string): string {
    return node.alias ? `${sql} AS ${quoteAlias(node.alias, this.dialect)}` : sql
  }

  /** `NAME([DISTINCT] args [ORDER BY …] [RETURNING t]) [WITHIN GROUP …] [FILTER …]`. */
  protected printCallBody(node: FunctionCallNode): string {
    const distinctPrefix = node.distinct ? "DISTINCT " : ""
    let inner = `${distinctPrefix}${this.printList(node.args)}`
    if (node.orderBy && node.orderBy.length > 0) {
      inner += ` ORDER BY ${node.orderBy.map((o) => this.printOrderBy(o)).join(", ")}`
    }
    // SQL:2016 JSON-function `RETURNING <type>` clause — emitted
    // inside the argument-list parentheses (`JSON_VALUE(json, '$.x'
    // RETURNING int)`). Only `JSON_VALUE` and `JSON_QUERY` populate
    // this slot; other functions ignore it.
    if (node.returningType !== undefined) {
      assertFeature(this.info, "JSON_RETURNING_CLAUSE")
      validateDataType(node.returningType)
      inner += ` RETURNING ${node.returningType}`
    }
    // Uppercase only standard SQL / ANSI built-ins for portability.
    // User-defined and extension functions keep their original casing
    // so quoted identifiers in PG / case-sensitive MySQL collations
    // resolve to the right function.
    const upper = node.name.toUpperCase()
    const emittedName = STANDARD_FUNCTIONS.has(upper) ? upper : node.name
    let result = `${emittedName}(${inner})`
    // Clause ordering per SQL standard:
    //   FN(args) WITHIN GROUP (...) FILTER (WHERE ...) OVER (...)
    // `OVER` is emitted by `printWindowFunction` upstream, so just
    // make sure WITHIN GROUP precedes FILTER here.
    if (node.withinGroup && node.withinGroup.length > 0) {
      result += ` WITHIN GROUP (ORDER BY ${node.withinGroup.map((o) => this.printOrderBy(o)).join(", ")})`
    }
    if (node.filter) {
      result += ` FILTER (WHERE ${this.printPredicate(node.filter)})`
    }
    if (node.ignoreNulls) {
      assertFeature(this.info, "WINDOW_NULL_TREATMENT")
      result += " IGNORE NULLS"
    }
    return this.withAlias(node, result)
  }

  protected printRowCount(node: ExpressionNode, kind: RowCountKind): string {
    const param = rowCountParam(node, kind)
    return param === undefined ? this.printExpression(node) : this.printParam(param)
  }

  protected printParam(node: ParamNode): string {
    const slot = this.bindSlot(node.value, node.codec, node.column, node.paramType)
    if (node.visible && !this.inline) this.markVisible()
    this.bound?.push(node)
    return slot
  }

  /** Binds a value and returns its placeholder; with `inline`, returns it as a literal. */
  protected bindSlot(
    value: unknown,
    codec?: Codec,
    column?: string,
    paramType?: ParamType,
  ): string {
    if (this.inline) {
      return debugLiteral({ value, codec, column, dialect: this.dialect })
    }
    this.params.push(this.bindValue(value, codec, column))
    if (paramType !== undefined) this.paramTypes[this.params.length - 1] = paramType
    return formatParam(this.params.length - 1, this.dialect)
  }

  /**
   * The value a driver receives for the next parameter: only plain values pass (see `bindParam`),
   * and a `bigint` becomes its decimal string because `pg` and mysql2 reject a bare one. A
   * compiled query's placeholder or late value stays as it is until it is filled and checked there.
   */
  protected bindValue(value: unknown, codec?: Codec, column?: string): unknown {
    if (isPlaceholder(value)) return codec === undefined ? value : { ...value, codec, column }
    if (value instanceof LateValue) {
      return codec === undefined ? value : new LateValue(value.read, codec, column)
    }
    return this.coerceParam(value, this.params.length + 1, codec, column)
  }

  coerceParam = (value: unknown, position = 1, codec?: Codec, column?: string): unknown =>
    bindParam(encodeParam(value, codec, this.dialect, position, column), position, this.dialect)

  protected printRaw(node: RawNode): string {
    // `sql` tagged templates leave NUL-delimited sentinels (`raw-sentinel.ts`)
    // that users can't type in a string literal: parameters, expressions,
    // identifiers and literals. They are filled in for this dialect in text
    // order, which is the order positional `?` parameters bind in.
    if (!hasParamSentinel(node.sql)) {
      for (const value of node.params) this.params.push(this.bindValue(value))
    }
    return resolveRawSentinels(node.sql, this.dialect, {
      param: (i) => this.bindSlot(node.params[i]),
      expr: (i) => this.printEmbedded(node.exprs![i]!),
      literal: (value) => this.printLiteral({ type: "literal", value }),
    })
  }

  /** An expression inside the text of an `sql` template. */
  protected printEmbedded(node: ExpressionNode): string {
    return this.printExpression(node)
  }

  protected printSubquery(node: SubqueryNode): string {
    let result = this.nested(node.query)
    if (node.alias) {
      result += ` AS ${quoteAlias(node.alias, this.dialect)}`
      if (node.columnAliases?.length) {
        result += ` (${node.columnAliases.map((c) => quoteIdentifier(c, this.dialect)).join(", ")})`
      }
    }
    return result
  }

  protected printBetween(node: BetweenNode): string {
    if (node.symmetric && this.dialect !== "pg") {
      // `BETWEEN SYMMETRIC` is a PG extension — MySQL, SQLite, MSSQL
      // all reject the keyword at parse. The operand-reorder rewrite
      // depends on GREATEST/LEAST (itself not portable), so refuse
      // rather than silently change semantics.
      throw unsupportedFeature(
        this.info,
        "BETWEEN_SYMMETRIC",
        undefined,
        "Write `x BETWEEN LEAST(a, b) AND GREATEST(a, b)`, or both orders of the bounds with OR.",
      )
    }
    const neg = node.negated ? "NOT " : ""
    const sym = node.symmetric ? " SYMMETRIC" : ""
    return `(${this.printExpression(node.expr)} ${neg}BETWEEN${sym} ${this.printExpression(node.low)} AND ${this.printExpression(node.high)})`
  }

  protected printIn(node: InNode): string {
    const neg = node.negated ? "NOT " : ""
    if (Array.isArray(node.values)) {
      const values = node.values
      const len = values.length
      // `IN ()` is a syntax error in every dialect. Constant-fold empty
      // lists to the logically-equivalent boolean constant so SQL stays valid.
      // NOT IN (∅) is always TRUE; IN (∅) is always FALSE. MSSQL rejects
      // bare TRUE/FALSE in predicates, so use the portable `(1=0)` / `(1=1)`.
      if (len === 0) {
        if (this.dialect === "mssql") return node.negated ? "(1=1)" : "(1=0)"
        return node.negated ? "TRUE" : "FALSE"
      }
      // Fast path: every value is a leaf ParamNode (the common case for
      // `col.in([1, 2, 3, ...])`). Format each placeholder inline instead
      // of dispatching through the full `printExpression` visitor. At
      // 100-value arity this is ~3× faster — the visitor switch + method
      // call overhead per value dominates the per-call cost.
      let allParams = true
      for (let i = 0; i < len; i++) {
        if (values[i]!.type !== "param") {
          allParams = false
          break
        }
      }
      if (allParams) {
        const expr = this.printExpression(node.expr)
        let list = this.printParam(values[0] as ParamNode)
        for (let i = 1; i < len; i++) list = `${list}, ${this.printParam(values[i] as ParamNode)}`
        return `(${expr} ${neg}IN (${list}))`
      }
      return `(${this.printExpression(node.expr)} ${neg}IN (${this.printList(values)}))`
    }
    return `(${this.printExpression(node.expr)} ${neg}IN ${this.nested(node.values)})`
  }

  protected printIsNull(node: IsNullNode): string {
    const neg = node.negated ? " NOT" : ""
    return `(${this.printExpression(node.expr)} IS${neg} NULL)`
  }

  /**
   * `(expr IS [NOT] JSON [VALUE|SCALAR|ARRAY|OBJECT])` — SQL:2016
   * predicate. PG 16+, MySQL 8, MSSQL all accept every form. SQLite
   * has no equivalent — the SQLite printer overrides this method to
   * throw `UnsupportedDialectFeatureError`.
   *
   * Bare `IS JSON` (no `kind`) is equivalent to `IS JSON VALUE` per
   * the standard. We emit the bare form when `kind` is undefined so
   * dialects free to interpret it (and to keep snapshots compact).
   */
  protected printIsJson(node: IsJsonNode): string {
    assertFeature(this.info, "IS_JSON_PREDICATE")
    if (node.kind !== undefined && node.kind !== "value") assertFeature(this.info, "IS_JSON_KIND")
    const neg = node.negated ? " NOT" : ""
    const kind =
      node.kind === undefined
        ? ""
        : node.kind === "value"
          ? " VALUE"
          : node.kind === "scalar"
            ? " SCALAR"
            : node.kind === "array"
              ? " ARRAY"
              : " OBJECT"
    return `(${this.printExpression(node.expr)} IS${neg} JSON${kind})`
  }

  protected printCase(node: CaseNode): string {
    const parts: string[] = ["CASE"]
    if (node.operand) {
      parts.push(this.printExpression(node.operand))
    }
    for (const when of node.whens) {
      parts.push(
        "WHEN",
        node.operand ? this.printExpression(when.condition) : this.printPredicate(when.condition),
        "THEN",
        this.printBranch(when.result, node),
      )
    }
    if (node.else_) {
      parts.push("ELSE", this.printBranch(node.else_, node))
    }
    parts.push("END")
    return parts.join(" ")
  }

  /** A THEN or ELSE result of `_node`. */
  protected printBranch(result: ExpressionNode, _node: CaseNode): string {
    return this.printExpression(result)
  }

  protected printCast(node: CastNode): string {
    if (node.exact === "text") return `CAST(${this.printExpression(node.expr)} AS text)`
    if (node.exact === "value") return this.printExpression(node.expr)
    validateDataType(node.dataType)
    if (isJsonType(node.dataType)) assertFeature(this.info, "CAST_AS_JSON")
    return `CAST(${this.printExpression(node.expr)} AS ${castTypeFor(this.dialect, node.dataType)})`
  }

  /** COLLATE binds tighter than any operator, so an operand that ends in one is parenthesised. */
  protected printCollate(node: CollateNode): string {
    return `${this.printTight(node.expr)} COLLATE ${collationName(node.collation, this.dialect)}`
  }

  protected printExists(node: ExistsNode): string {
    const neg = node.negated ? "NOT " : ""
    return `(${neg}EXISTS ${this.nested(node.query)})`
  }

  protected printStar(node: StarNode): string {
    return node.table ? `${quoteAlias(node.table, this.dialect)}.*` : "*"
  }

  protected printTableRef(ref: TableRefNode): string {
    let result = quoteTableRef(ref.name, this.dialect, ref.schema, ref.catalog)
    if (ref.temporal) {
      assertFeature(this.info, "TEMPORAL_FOR_SYSTEM_TIME")
      result += ` ${this.printTemporalClause(ref.temporal)}`
    }
    if (ref.alias) {
      result += ` AS ${quoteAlias(ref.alias, this.dialect)}`
    }
    if (ref.sample) {
      assertFeature(this.info, "TABLESAMPLE")
      result += ` ${this.printTableSample(checkTableSample(ref.sample))}`
    }
    const hints = ref.hints ? this.printTableHints(checkTableHints(ref.hints)) : ""
    return hints === "" ? result : `${result} ${hints}`
  }

  protected printTableSample(sample: TableSample): string {
    const seed = sample.seed === undefined ? "" : ` REPEATABLE (${sample.seed})`
    return `TABLESAMPLE ${sample.method.toUpperCase()} (${sample.percent})${seed}`
  }

  /** The hints this dialect has, or an empty string. */
  protected printTableHints(_hints: TableHints): string {
    return ""
  }

  protected printSource(source: NonNullable<SelectNode["from"]>): string {
    switch (source.type) {
      case "subquery":
        return this.printSubquery(source)
      case "graph_table":
        return this.printGraphTable(source)
      case "values_clause":
        return this.printValuesClause(source)
      case "table_function":
        assertFeature(this.info, TABLE_FUNCTION_FEATURES[source.fn])
        return this.printTableFunction(source)
      case "table_ref":
        return this.printTableRef(source)
    }
  }

  protected printTableFunction(source: TableFunctionNode): string {
    throw unsupportedFeature(this.info, TABLE_FUNCTION_FEATURES[source.fn])
  }

  /** `AS "alias"("column", …)` */
  protected sourceAlias(source: TableFunctionNode, columns: readonly string[] = []): string {
    const list = columns.map((c) => quoteIdentifier(c, this.dialect)).join(", ")
    const alias = `AS ${quoteAlias(source.alias, this.dialect)}`
    return list === "" ? alias : `${alias}(${list})`
  }

  protected unsupportedExtract(field: string): UnsupportedDialectFeatureError {
    const runsOn: readonly Engine[] =
      field === "WEEK"
        ? ["pg", "mysql", "mariadb", "mssql"]
        : field === "ISOYEAR"
          ? ["pg", "mysql", "mariadb"]
          : ["pg"]
    return unsupportedForm(this.info, `EXTRACT(${field} FROM …)`, runsOn)
  }

  /**
   * Print a GRAPH_TABLE clause — SQL:2023 Part 16 (SQL/PGQ).
   *
   * Default emits the standard `GRAPH_TABLE(graph MATCH ... COLUMNS ...)`
   * form. Dialects with non-standard graph extensions (e.g. Apache AGE's
   * `cypher('graph', $$...$$) AS g(col agtype)`) override this method.
   */
  protected printGraphTable(node: import("../ast/graph-nodes.ts").GraphTableNode): string {
    const pattern = this._inlineGraphPattern(node.match)
    const cols = node.columns
      .map((c) => (c.alias ? `${c.expr} AS ${quoteAlias(c.alias, this.dialect)}` : c.expr))
      .join(", ")
    const parts = [`GRAPH_TABLE (${quoteIdentifier(node.graph, this.dialect)}`, `MATCH ${pattern}`]
    if (node.where) parts.push(`WHERE ${this.printPredicate(node.where)}`)
    parts.push(`COLUMNS (${cols}))`)
    let result = parts.join(" ")
    if (node.alias) result += ` AS ${quoteAlias(node.alias, this.dialect)}`
    return result
  }

  /**
   * Substitute `GRAPH_PARAM_TOKEN` placeholders in a pattern string with
   * parameter references collected through the normal params pipeline.
   */
  protected _inlineGraphPattern(pattern: import("../ast/graph-nodes.ts").GraphPatternNode): string {
    const token = "\x00SUMAK_GRAPH_PARAM\x00"
    const pieces = pattern.pattern.split(token)
    // Defensive: if the user's literal pattern text contained the
    // internal sentinel, the split produces too many pieces and we'd
    // misalign params silently. Very unlikely (null bytes around a
    // reserved identifier) but the failure mode is data corruption.
    if (pieces.length !== pattern.paramValues.length + 1) {
      throw new InternalError(
        "GraphPatternNode: pattern text contains the SUMAK_GRAPH_PARAM sentinel, so parameters cannot be substituted safely",
      )
    }
    let result = pieces[0] ?? ""
    for (let i = 0; i < pattern.paramValues.length; i++) {
      result += this.bindSlot(pattern.paramValues[i]) + (pieces[i + 1] ?? "")
    }
    return result
  }

  protected printTemporalClause(clause: import("../ast/nodes.ts").TemporalClause): string {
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

  protected printReturning(returning: readonly ExpressionNode[]): string {
    return this.#outputs(returning)
  }

  protected printJoin(node: JoinNode): string {
    if (!node.on && node.joinType !== "CROSS") {
      // Without ON the join silently degrades to a cross product —
      // usually not what the user wanted. `CROSS JOIN` must be
      // requested explicitly.
      throw new InvalidNodeError(
        `${node.joinType} JOIN requires an ON condition. ` +
          "Use .innerJoin(t, on) / .leftJoin(t, on) / …, or .crossJoin(t) for an unconditional cross product.",
      )
    }
    if (node.on && node.joinType === "CROSS") {
      throw new InvalidNodeError(
        "CROSS JOIN cannot have an ON condition; use .innerJoin(t, on) to filter it.",
      )
    }
    const lateral = node.lateral ? " LATERAL" : ""
    const joined = `${node.joinType} JOIN${lateral} ${this.printSource(node.table)}`
    return node.on ? `${joined} ON ${this.printPredicate(node.on)}` : joined
  }

  protected printLockMode(mode: string): string {
    return `FOR ${mode}`
  }

  /**
   * Print `(VALUES (1, 'a'), (2, 'b')) AS t(id, name)`. Portable
   * syntax — PG / MySQL 8 / SQLite / MSSQL all accept this exact
   * form as a derived table in FROM / JOIN. Row count must be ≥ 1
   * and row arity must match the column-alias count; the builder
   * enforces both so the printer can trust them here.
   */
  protected printValuesClause(node: ValuesClauseNode): string {
    const rows = node.rows
      .map((row) => `(${row.map((e) => this.printExpression(e)).join(", ")})`)
      .join(", ")
    const aliasCols = node.columnAliases.map((c) => quoteIdentifier(c, this.dialect)).join(", ")
    return `(VALUES ${rows}) AS ${quoteAlias(node.alias, this.dialect)} (${aliasCols})`
  }

  protected printOrderBy(node: OrderByNode): string {
    let result = `${this.printExpression(node.expr)} ${node.direction}`
    if (node.nulls) {
      result += ` NULLS ${node.nulls}`
    }
    return result
  }

  protected printCTEs(ctes: CTENode[]): string {
    const hasRecursive = ctes.some((c) => c.recursive)
    const prefix = hasRecursive ? "WITH RECURSIVE" : "WITH"
    return `${prefix} ${ctes.map((c) => this.printCTE(c)).join(", ")}`
  }

  protected printCTE(cte: CTENode): string {
    const name = (c: string): string => quoteIdentifier(c, this.dialect)
    const names = (list: readonly string[]): string => list.map(name).join(", ")
    let sql = name(cte.name)
    if (cte.columns !== undefined && cte.columns.length > 0) sql += ` (${names(cte.columns)})`
    sql += " AS "
    if (cte.materialized !== undefined) {
      assertFeature(this.info, "CTE_MATERIALIZED")
      sql += cte.materialized ? "MATERIALIZED " : "NOT MATERIALIZED "
    }
    if (cte.search !== undefined || cte.cycle !== undefined) {
      assertFeature(this.info, "RECURSIVE_SEARCH_CYCLE")
    }
    sql += this.nested(cte.query)
    if (cte.search !== undefined) {
      const { by, order, set } = cte.search
      const first = order === "depth" ? "DEPTH" : "BREADTH"
      sql += ` SEARCH ${first} FIRST BY ${names(by)} SET ${name(set)}`
    }
    if (cte.cycle !== undefined) {
      const { columns, set, using } = cte.cycle
      sql += ` CYCLE ${names(columns)} SET ${name(set)} USING ${name(using)}`
    }
    return sql
  }

  protected printJsonAccess(node: JsonAccessNode): string {
    // PG path operators `#>` / `#>>` expect the path as a text-array literal
    // (`'{a,b,c}'`), not a dotted string. `->` / `->>` accept a single key
    // (string literal) OR an integer index (bare number — no quotes).
    // `jsonCol("data").at("0")` stores "0" as the path — decimal-only
    // strings render as bare integers so array navigation works. Users
    // who really want an object key named "0" can use `at('"0"')` …
    // rare edge, documented.
    const isPath = node.operator === "#>" || node.operator === "#>>"
    const pathLiteral = isPath
      ? `'{${pgJsonPathSegments(node.path).join(",")}}'`
      : /^\d+$/.test(node.path)
        ? node.path // bare integer → array index
        : this.printLiteral({ type: "literal", value: node.path })
    let result = `${this.printExpression(node.expr)}${node.operator}${pathLiteral}`
    if (node.alias) {
      result += ` AS ${quoteAlias(node.alias, this.dialect)}`
    }
    return result
  }

  protected printArrayExpr(node: ArrayExprNode): string {
    return `ARRAY[${this.printList(node.elements)}]`
  }

  protected printWindowFunction(node: WindowFunctionNode): string {
    const parts: string[] = []
    // Signal to `printFunctionCall` that we're legitimately emitting a
    // window-only function; otherwise the WINDOW_ONLY_FUNCTIONS guard
    // would fire on every ROW_NUMBER / LAG / LEAD / etc.
    const prev = this.insideOver
    this.insideOver = true
    try {
      parts.push(this.printFunctionCall(node.fn))
    } finally {
      this.insideOver = prev
    }
    parts.push("OVER")

    // Named-window reference: `OVER <name>` — partitionBy/orderBy/frame
    // on this node are ignored even if non-empty; the actual spec lives
    // on the enclosing SelectNode's `windows` entry.
    if (node.windowName !== undefined) {
      parts.push(quoteIdentifier(node.windowName, this.dialect))
      if (node.alias) {
        parts.push("AS", quoteAlias(node.alias, this.dialect))
      }
      return parts.join(" ")
    }

    const overParts: string[] = []
    if (node.partitionBy.length > 0) {
      overParts.push(
        `PARTITION BY ${node.partitionBy.map((p) => this.printExpression(p)).join(", ")}`,
      )
    }
    if (node.orderBy.length > 0) {
      overParts.push(`ORDER BY ${node.orderBy.map((o) => this.printOrderBy(o)).join(", ")}`)
    }
    if (node.frame) {
      overParts.push(this.printFrameSpec(node.frame))
    }

    parts.push(`(${overParts.join(" ")})`)

    if (node.alias) {
      parts.push("AS", quoteAlias(node.alias, this.dialect))
    }
    return parts.join(" ")
  }

  /**
   * Emit the comma-separated list inside the `WINDOW` clause on a
   * SELECT. Each entry renders as `<name> AS (<spec>)`, where the
   * inner spec is the same PG-grammar `[ basename ] [ PARTITION BY ]
   * [ ORDER BY ] [ frame ]` we use for inline OVER specs.
   *
   * Window inheritance: when `baseName` is set the spec opens with
   * the base name as a bare identifier — `w2 AS (w ORDER BY "y")`.
   * The DB validates the combination at parse (a derived window can't
   * redeclare PARTITION BY, etc.); we copy intent verbatim.
   */
  protected printNamedWindows(windows: NamedWindow[]): string {
    return windows.map((w) => this.printNamedWindow(w)).join(", ")
  }

  protected printNamedWindow(w: NamedWindow): string {
    const inner: string[] = []
    if (w.baseName !== undefined) {
      inner.push(quoteIdentifier(w.baseName, this.dialect))
    }
    if (w.partitionBy.length > 0) {
      inner.push(`PARTITION BY ${w.partitionBy.map((p) => this.printExpression(p)).join(", ")}`)
    }
    if (w.orderBy.length > 0) {
      inner.push(`ORDER BY ${w.orderBy.map((o) => this.printOrderBy(o)).join(", ")}`)
    }
    if (w.frame) {
      inner.push(this.printFrameSpec(w.frame))
    }
    return `${quoteIdentifier(w.name, this.dialect)} AS (${inner.join(" ")})`
  }

  protected printFrameSpec(frame: FrameSpec): string {
    const start = this.printFrameBound(frame.start)
    const base = frame.end
      ? `${frame.kind} BETWEEN ${start} AND ${this.printFrameBound(frame.end)}`
      : `${frame.kind} ${start}`
    if (frame.exclude === undefined) {
      return base
    }
    return `${base} ${this.printFrameExclude(frame.exclude)}`
  }

  /**
   * Render a SQL:2011 `EXCLUDE` modifier. Dialects that reject the
   * grammar (MySQL, MSSQL) override `printWindowFunction` and refuse
   * before reaching the frame, so this method is reachable only on
   * dialects that actually support it.
   */
  protected printFrameExclude(exclude: NonNullable<FrameSpec["exclude"]>): string {
    switch (exclude) {
      case "no_others":
        return "EXCLUDE NO OTHERS"
      case "current_row":
        return "EXCLUDE CURRENT ROW"
      case "group":
        return "EXCLUDE GROUP"
      case "ties":
        return "EXCLUDE TIES"
    }
  }

  protected printFrameBound(bound: FrameBound): string {
    switch (bound.type) {
      case "unbounded_preceding":
        return "UNBOUNDED PRECEDING"
      case "preceding":
        return `${bound.value} PRECEDING`
      case "current_row":
        return "CURRENT ROW"
      case "following":
        return `${bound.value} FOLLOWING`
      case "unbounded_following":
        return "UNBOUNDED FOLLOWING"
    }
  }

  protected printMerge(node: MergeNode): string {
    const parts: string[] = []

    if (node.ctes.length > 0) {
      parts.push(this.printCTEs(node.ctes))
    }

    parts.push(this.line("MERGE INTO"), this.printTableRef(node.target))
    parts.push(this.line("USING"))

    if (node.source.type === "subquery") {
      // MERGE carries its own `sourceAlias`; emitting the subquery's
      // inner alias too produces invalid `... AS "s" AS "s"`. Print
      // the subquery body without its alias, then append the
      // canonical `AS <sourceAlias>`.
      parts.push(this.printSubquery({ ...node.source, alias: undefined }))
    } else {
      parts.push(this.printTableRef(node.source))
    }

    parts.push("AS", quoteAlias(node.sourceAlias, this.dialect))
    parts.push(this.line("ON"), this.printPredicate(node.on))

    for (const when of node.whens) {
      if (when.type === "matched") {
        parts.push(this.line(this.printMergeWhenMatched(when)))
      } else if (when.type === "not_matched") {
        parts.push(this.line(this.printMergeWhenNotMatched(when)))
      } else if (when.type === "not_matched_by_source") {
        parts.push(this.line(this.printMergeWhenNotMatchedBySource(when)))
      } else {
        assertNever(when, "printMerge")
      }
    }

    if (node.returning.length > 0) {
      assertFeature(this.info, "MERGE_RETURNING")
      parts.push(this.line("RETURNING"), this.printReturning(node.returning))
    }

    return this.joinClauses(parts)
  }

  protected printMergeWhenMatched(when: MergeWhenMatched): string {
    const parts: string[] = ["WHEN MATCHED"]
    if (when.condition) {
      parts.push("AND", this.printPredicate(when.condition))
    }
    if (when.action === "delete") {
      parts.push("THEN DELETE")
    } else {
      parts.push("THEN UPDATE SET")
      const sets = (when.set ?? []).map(
        (s) => `${quoteIdentifier(s.column, this.dialect)} = ${this.printExpression(s.value)}`,
      )
      parts.push(sets.join(", "))
    }
    return parts.join(" ")
  }

  protected printMergeWhenNotMatched(when: MergeWhenNotMatched): string {
    const parts: string[] = ["WHEN NOT MATCHED"]
    if (when.condition) {
      parts.push("AND", this.printPredicate(when.condition))
    }
    parts.push("THEN INSERT")
    parts.push(`(${when.columns.map((c) => quoteIdentifier(c, this.dialect)).join(", ")})`)
    parts.push(`VALUES (${when.values.map((v) => this.printExpression(v)).join(", ")})`)
    return parts.join(" ")
  }

  protected printMergeWhenNotMatchedBySource(when: MergeWhenNotMatchedBySource): string {
    const parts: string[] = ["WHEN NOT MATCHED BY SOURCE"]
    if (when.condition) {
      parts.push("AND", this.printPredicate(when.condition))
    }
    if (when.action === "delete") {
      parts.push("THEN DELETE")
    } else {
      parts.push("THEN UPDATE SET")
      const sets = (when.set ?? []).map(
        (s) => `${quoteIdentifier(s.column, this.dialect)} = ${this.printExpression(s.value)}`,
      )
      parts.push(sets.join(", "))
    }
    return parts.join(" ")
  }

  protected printAliasedExpr(node: AliasedExprNode): string {
    return `${this.printExpression(node.expr)} AS ${quoteAlias(node.alias, this.dialect)}`
  }

  protected printTuple(node: TupleNode): string {
    return `(${this.printList(node.elements)})`
  }

  protected printExplain(node: ExplainNode): string {
    const parts: string[] = ["EXPLAIN"]
    if (node.analyze) {
      parts.push("ANALYZE")
    }
    if (node.format) {
      parts.push(`(FORMAT ${node.format})`)
    }
    parts.push(this.line(this.printNode(node.statement)))
    return this.joinClauses(parts)
  }

  protected printFullTextSearch(node: FullTextSearchNode): string {
    let result = `(${this.printTsVector(node)} @@ ${this.printTsQuery(node)})`
    if (node.alias) {
      result += ` AS ${quoteAlias(node.alias, this.dialect)}`
    }
    return result
  }

  protected printTsVector(node: FullTextSearchNode): string {
    const cols = node.columns.map((c) => this.printExpression(c)).join(" || ' ' || ")
    return `to_tsvector(${this.printTsConfig(node)}${cols})`
  }

  protected printTsQuery(node: FullTextSearchNode): string {
    if (node.mode === "web") assertFeature(this.info, "FTS_WEB_QUERY")
    const parse = node.mode === "web" ? "websearch_to_tsquery" : "to_tsquery"
    return `${parse}(${this.printTsConfig(node)}${this.printExpression(node.query)})`
  }

  /** `language` prints as an escaped string literal, so it cannot end the argument. */
  protected printTsConfig(node: FullTextSearchNode): string {
    return node.language ? `${quoteStringLiteral(node.language, this.dialect)}, ` : ""
  }
}

/**
 * Split a dotted JSON-path string (`"a.b.c"` or `"a.0.c"` with numeric
 * indices) into segments for a PG text-array literal `{a,b,c}`. Rejects
 * segments containing characters that would break the array literal
 * (single quote, comma, brace) so `atPath` can't become an injection
 * vector for attacker-controlled path strings.
 */
export function pgJsonPathSegments(path: string): string[] {
  const parts = path.split(".")
  for (const p of parts) {
    // Reject anything that could break the array-literal context:
    //   quotes/comma/brace — direct syntax,
    //   backslash — PG treats `\c` as an escape inside an array string,
    //   newline/CR — upper-layer loggers and SQL sanitizers are often
    //   line-oriented; don't let a path smuggle one through.
    if (p.length === 0 || /["',{}\\\n\r]/.test(p)) {
      throw new UnsafeInputError(
        `Invalid JSON path segment ${quote(p)} — segments must be non-empty ` +
          "and must not contain quote, comma, brace, backslash, or newline characters.",
      )
    }
  }
  return parts
}
