import type { TableHints } from "../ast/hints.ts"
import type {
  ArrayExprNode,
  BinaryOpNode,
  CastNode,
  DateIntervalNode,
  DeleteNode,
  ExpressionNode,
  FullTextSearchNode,
  FunctionCallNode,
  FunctionHelper,
  InsertNode,
  IsJsonNode,
  JoinNode,
  JsonFromNode,
  JsonShape,
  LiteralNode,
  ParamNode,
  QuantifiedExprNode,
  SelectNode,
  TableFunctionNode,
  TableRefNode,
  UpdateNode,
  ValuesClauseNode,
} from "../ast/nodes.ts"
import { assertFeature, unsupportedFeature, unsupportedForm } from "../dialect/features.ts"
import type { Dialect } from "../dialect/types.ts"
import { InvalidExpressionError } from "../errors.ts"
import { quoteAlias, quoteIdentifier } from "../utils/identifier.ts"
import { jsonPathLiteral } from "../utils/json-path.ts"
import { quoteStringLiteral } from "../utils/security.ts"
import { BasePrinter } from "./base.ts"
import { distinctOnAsRowNumber } from "./distinct-on.ts"
import {
  assertQualified,
  assertReturnsTarget,
  grouped,
  isLimited,
  movedJoins,
} from "./dml-sources.ts"
import { ORDINAL } from "./json-from.ts"
import { rankedSelect } from "./ranked-select.ts"
import { searchOf } from "./search.ts"
import { hasDistinctOn } from "./set-operation.ts"

/** A function took about 100 arguments before SQLite 3.48. */
const OBJECT_PAIRS = 50

/** @internal */
export class SqlitePrinter extends BasePrinter {
  constructor(dialect?: Dialect) {
    super("sqlite", dialect)
  }

  protected override groupSetOperand(sql: string): string {
    return this.joinClauses(["SELECT *", this.line(`FROM ${this.wrap(sql)}`)])
  }

  /** What each statement being printed reads, the innermost last. */
  #sources: (readonly NonNullable<SelectNode["from"]>[])[] = []

  #reading(sources: readonly SelectNode["from"][], print: () => string): string {
    this.#sources.push(sources.filter((s) => s !== undefined))
    try {
      return print()
    } finally {
      this.#sources.pop()
    }
  }

  protected override printSelect(node: SelectNode): string {
    return this.#reading([node.from, ...node.joins.map((j) => j.table)], () =>
      this.#printSelect(node),
    )
  }

  #printSelect(node: SelectNode): string {
    if (hasDistinctOn(node)) {
      return this.printSelect(distinctOnAsRowNumber(node, this.engine))
    }
    if (node.withTies) {
      return this.printSelect(rankedSelect(node, "sqlite"))
    }
    if (node.lock) {
      assertFeature(this.info, "FOR_UPDATE")
    }
    if (node.offset && !node.limit) {
      return super.printSelect({ ...node, limit: { type: "raw", sql: "-1", params: [] } })
    }
    return super.printSelect(node)
  }

  protected override printJsonValue(shape: JsonShape, sql: string): string {
    switch (shape) {
      case "int64":
        return `CAST(${sql} AS TEXT)`
      case "float":
        return `CASE WHEN ${sql} IS NOT NULL THEN format('%!.17g', ${sql}) END`
      case "binary":
        return `CASE WHEN ${sql} IS NOT NULL THEN hex(${sql}) END`
      case "json":
      case "nested":
        return `json(${sql})`
      default:
        return sql
    }
  }

  protected override printJsonFrom(node: JsonFromNode): string {
    const ordered = node.kind === "array" && node.query.orderBy.length > 0
    const values = this.jsonOutputs(node).map(({ name, shape }) => ({
      name,
      sql: this.printJsonValue(shape, this.jsonColumn(name)),
    }))
    let object = `json_object(${values
      .slice(0, OBJECT_PAIRS)
      .map((v) => `${quoteStringLiteral(v.name, "sqlite")}, ${v.sql}`)
      .join(", ")})`
    for (let at = OBJECT_PAIRS; at < values.length; at += OBJECT_PAIRS - 1) {
      const pairs = values
        .slice(at, at + OBJECT_PAIRS - 1)
        .map((v) => `${quoteStringLiteral(`$."${v.name}"`, "sqlite")}, ${v.sql}`)
      object = `json_insert(${object}, ${pairs.join(", ")})`
    }
    const order = ordered ? ` ORDER BY ${this.jsonColumn(ORDINAL)}` : ""
    const value = node.kind === "array" ? `json_group_array(${object}${order})` : object
    return `(SELECT ${value} FROM ${this.printJsonRows(node, ordered)})`
  }

  /** SQLite rejects `"t".*` in RETURNING; its bare `*` already means the target's columns only. */
  protected override printReturning(returning: readonly ExpressionNode[]): string {
    return super.printReturning(
      returning.map((r) => (r.type === "star" ? { type: "star" as const } : r)),
    )
  }

  protected override printParam(node: ParamNode): string {
    const slot = super.printParam(node)
    return node.affinity === undefined ? slot : `CAST(${slot} AS ${node.affinity.toUpperCase()})`
  }

  /** A page key is compared as it is stored: a cast to text would drop digits of a REAL. */
  protected override printCast(node: CastNode): string {
    return node.exact === "text" ? this.printExpression(node.expr) : super.printCast(node)
  }

  /**
   * SQLite does not support `LATERAL`; a table function sees the tables to its
   * left without it. Reject a subquery instead of silently emitting
   * `INNER JOIN LATERAL (...)` which the driver would then reject at
   * execution time with a confusing generic error.
   */
  protected override printJoin(node: JoinNode): string {
    if (node.lateral && node.table.type === "table_function") {
      return super.printJoin({ ...node, lateral: false })
    }
    if (node.lateral) {
      assertFeature(this.info, "LATERAL_JOIN")
    }
    return super.printJoin(node)
  }

  /** SQLite has no column list on a derived table; the columns of a VALUES list are `column1`, `column2`, … */
  protected override printValuesClause(node: ValuesClauseNode): string {
    const columns = node.columnAliases.map(
      (c, i) => `column${i + 1} AS ${quoteAlias(c, this.dialect)}`,
    )
    const rows = node.rows.map((r) => `(${r.map((e) => this.printExpression(e)).join(", ")})`)
    return `(SELECT ${columns.join(", ")} FROM (VALUES ${rows.join(", ")})) AS ${quoteAlias(node.alias, this.dialect)}`
  }

  protected override printTableFunction(source: TableFunctionNode): string {
    if (source.fn !== "json_elements" && source.fn !== "json_entries") {
      return super.printTableFunction(source)
    }
    return `json_each(${this.printExpression(source.args[0]!)}) ${this.sourceAlias(source)}`
  }

  protected override printTableHints(hints: TableHints): string {
    if (hints.sqlite === undefined) return ""
    return hints.sqlite.indexedBy === undefined
      ? "NOT INDEXED"
      : `INDEXED BY ${quoteIdentifier(hints.sqlite.indexedBy, this.dialect)}`
  }

  protected override printInsert(node: InsertNode): string {
    if (node.overriding) {
      // SQLite has no OVERRIDING clause and no SQL-standard identity
      // columns either — `INTEGER PRIMARY KEY` rowid columns accept
      // user-supplied values directly, so the clause is unnecessary
      // and would not parse.
      assertFeature(this.info, "INSERT_OVERRIDING")
    }
    const source = node.source
    if (
      node.onConflict &&
      source &&
      !source.where &&
      !source.setOp &&
      source.groupBy.length === 0 &&
      !source.having &&
      source.orderBy.length === 0 &&
      !source.limit
    ) {
      return super.printInsert({
        ...node,
        source: { ...source, where: { type: "raw", sql: "true", params: [] } },
      })
    }
    return super.printInsert(node)
  }

  protected override printUpdate(node: UpdateNode): string {
    const joined = node.joins.map((j) => j.table)
    if (node.from) assertReturnsTarget(node.returning, node.table, [node.from, ...joined])
    return this.#reading([node.table, node.from, ...joined], () => super.printUpdate(node))
  }

  protected override printDelete(node: DeleteNode): string {
    return this.#reading([node.table, node.using, ...node.joins.map((j) => j.table)], () =>
      this.#printDelete(node),
    )
  }

  /** SQLite has no multi-table DELETE: the other tables go into an EXISTS. */
  #printDelete(node: DeleteNode): string {
    if (!node.using && node.joins.length === 0) return super.printDelete(node)
    if (node.limit || (node.orderBy && node.orderBy.length > 0)) {
      isLimited(node, node.using, "sqlite")
    }
    const { first, rest, on } = movedJoins(node, "sqlite")
    assertReturnsTarget(node.returning, node.table, [first, ...rest.map((j) => j.table)])
    if (node.where) assertQualified(node.where)

    const parts: string[] = []
    if (node.ctes.length > 0) parts.push(this.printCTEs(node.ctes))
    parts.push(this.line("DELETE FROM"), this.printTableRef(node.table), this.line("WHERE"))
    const conditions = [on, node.where].filter((c) => c !== undefined)
    const rows = this.deeper(() => {
      const select = [this.line("SELECT 1"), this.line("FROM"), this.printSourceList(first, rest)]
      const where = conditions.map((c) => this.printPredicate(grouped(c))).join(" AND ")
      if (where !== "") select.push(this.line("WHERE"), where)
      return this.joinClauses(select)
    })
    parts.push(`EXISTS ${this.wrap(rows)}`)
    if (node.returning.length > 0) {
      parts.push(this.line("RETURNING"), this.printReturning(node.returning))
    }
    return this.joinClauses(parts)
  }

  /** SQLite has no `ARRAY[...]` literal syntax. */
  protected override printArrayExpr(_node: ArrayExprNode): string {
    throw unsupportedFeature(this.info, "ARRAY_LITERALS")
  }

  /** SQLite has no ANY/ALL quantified comparison. */
  protected override printQuantified(_node: QuantifiedExprNode): string {
    assertFeature(this.info, "QUANTIFIED_SUBQUERY")
    return "" // unreachable — assertFeature throws
  }

  /** SQLite does not implement ANSI `MERGE`; use INSERT ... ON CONFLICT DO UPDATE. */
  protected override printMerge(_node: import("../ast/nodes.ts").MergeNode): string {
    throw unsupportedFeature(this.info, "MERGE_STATEMENT")
  }

  /**
   * SQLite `->` / `->>` (3.38+) require the RHS to be a JSONPath
   * starting with `$` (`data->'$.name'`, `data->'$[0]'`). The base
   * printer emits PG's bare-key form, which SQLite rejects. Rewrite
   * the path literal here. `#>` / `#>>` are PG-specific — reject.
   */
  protected override printJsonAccess(node: import("../ast/nodes.ts").JsonAccessNode): string {
    if (node.operator === "#>" || node.operator === "#>>") {
      throw unsupportedFeature(
        this.info,
        "JSON_PATH_ARROW",
        `${node.operator} JSON path operator`,
        "Use json_extract(expr, '$.a.b'), or chain `->` one key at a time.",
      )
    }
    const pathLiteral = jsonPathLiteral(node.path, "sqlite")
    const result = `${this.printExpression(node.expr)}${node.operator}${pathLiteral}`
    return node.alias ? `${result} AS ${quoteAlias(node.alias, this.dialect)}` : result
  }

  /**
   * SQLite's `EXPLAIN` returns bytecode opcodes (rarely what users
   * want); `EXPLAIN QUERY PLAN` is the form most callers mean. Neither
   * accepts `ANALYZE` or `(FORMAT …)` — both PG-specific. Reject the
   * PG options and point at raw SQL for the two SQLite forms.
   */
  protected override printExplain(node: import("../ast/nodes.ts").ExplainNode): string {
    if (node.analyze) {
      throw unsupportedFeature(
        this.info,
        "EXPLAIN_ANALYZE",
        undefined,
        "Use EXPLAIN QUERY PLAN through raw SQL.",
      )
    }
    if (node.format) {
      const { format } = node
      if (format === "TEXT" || format === "TRADITIONAL") {
        throw unsupportedForm(
          this.info,
          `EXPLAIN (FORMAT ${format}) (SQLite has only EXPLAIN and EXPLAIN QUERY PLAN)`,
          format === "TEXT" ? ["pg"] : ["mysql", "mariadb"],
        )
      }
      throw unsupportedFeature(
        this.info,
        `EXPLAIN_${format}` as const,
        undefined,
        "SQLite has only EXPLAIN and EXPLAIN QUERY PLAN; leave the format out.",
      )
    }
    return super.printExplain(node)
  }

  /**
   * Functions SQLite spells differently print its form; the ones it lacks
   * are refused by `FUNCTION_FEATURES` before this runs.
   *
   * SQLite has no scalar `GREATEST` / `LEAST`; `MAX(a, b, …)` /
   * `MIN(a, b, …)` with multiple arguments act as the scalar form. Note:
   * SQLite's `MAX(a, NULL)` returns NULL while PG `GREATEST` skips NULLs.
   */
  protected override printDialectFunction(
    node: FunctionCallNode,
    upper: string,
  ): string | undefined {
    if (node.extractField !== undefined) return this.printSqliteExtract(node)
    if (node.isPositionCall) {
      const [needle, haystack] = node.args
      if (!needle || !haystack || node.args.length !== 2) {
        throw new InvalidExpressionError(
          "POSITION requires exactly two arguments (needle, haystack)",
        )
      }
      const h = this.printExpression(haystack)
      return this.withAlias(node, `INSTR(${h}, ${this.printExpression(needle)})`)
    }
    switch (upper) {
      case "NOW":
        return this.withAlias(node, "CURRENT_TIMESTAMP")
      case "JSON_EXISTS": {
        const [doc, path] = node.args
        if (!doc || !path || node.args.length !== 2) {
          throw new InvalidExpressionError(
            "JSON_EXISTS requires exactly two arguments (document, path)",
          )
        }
        return this.withAlias(
          node,
          `(json_type(${this.printExpression(doc)}, ${this.printExpression(path)}) IS NOT NULL)`,
        )
      }
      case "JSON_BUILD_OBJECT":
        return this.printCallBody({ ...node, name: "json_object" })
      case "TO_JSON":
        return this.printCallBody({ ...node, name: "json_quote" })
      case "JSON_AGG":
        return this.printCallBody({ ...node, name: "json_group_array" })
      case "GREATEST":
      case "LEAST":
        // Single-arg MAX/MIN is the aggregate form, not the scalar.
        if (node.args.length < 2) {
          throw unsupportedForm(
            this.info,
            `${upper} requires 2+ args on SQLite (single-arg MAX/MIN is the aggregate form, not scalar)`,
            ["pg", "mssql"],
          )
        }
        return this.printCallBody({ ...node, name: upper === "GREATEST" ? "MAX" : "MIN" })
    }
    return undefined
  }

  /**
   * `EXTRACT` becomes `strftime` cast to an integer for the fields it has an
   * exact equivalent of; the others are refused. SECOND is the whole second
   * (PG's includes the fraction). Dates must be stored as ISO-8601 text.
   */
  private printSqliteExtract(node: FunctionCallNode): string {
    const field = node.extractField!
    const arg = node.args[0]
    if (!arg) throw new InvalidExpressionError("EXTRACT requires exactly one expression argument")
    const part = (format: string): string =>
      `CAST(strftime('${format}', ${this.printExpression(arg)}) AS INTEGER)`
    switch (field) {
      case "YEAR":
        return this.withAlias(node, part("%Y"))
      case "MONTH":
        return this.withAlias(node, part("%m"))
      case "DAY":
        return this.withAlias(node, part("%d"))
      case "HOUR":
        return this.withAlias(node, part("%H"))
      case "MINUTE":
        return this.withAlias(node, part("%M"))
      case "SECOND":
        return this.withAlias(node, part("%S"))
      case "DOW":
        return this.withAlias(node, part("%w"))
      case "DOY":
        return this.withAlias(node, part("%j"))
      case "QUARTER":
        return this.withAlias(node, `((${part("%m")} + 2) / 3)`)
      case "ISODOW":
        return this.withAlias(node, `((${part("%w")} + 6) % 7 + 1)`)
    }
    throw this.unsupportedExtract(field)
  }

  protected override printIsJson(node: IsJsonNode): string {
    if (node.kind !== undefined && node.kind !== "value") assertFeature(this.info, "IS_JSON_KIND")
    const valid = `json_valid(${this.printExpression(node.expr)})`
    return node.negated ? `(NOT ${valid})` : valid
  }

  /**
   * SQLite has `IS` / `IS NOT` for null-safe equality but not
   * `IS [NOT] DISTINCT FROM`, and has no `ILIKE`. Reject both so
   * callers explicitly pick the SQLite-idiomatic form.
   */
  protected override printBinaryOp(node: BinaryOpNode): string {
    if (node.op === "IS NOT DISTINCT FROM") {
      // SQLite: `a IS b` IS already null-safe equality.
      return `(${this.printExpression(node.left)} IS ${this.printExpression(node.right)})`
    }
    if (node.op === "IS DISTINCT FROM") {
      return `(${this.printExpression(node.left)} IS NOT ${this.printExpression(node.right)})`
    }
    if (node.op === "ILIKE" || node.op === "NOT ILIKE") {
      assertFeature(this.info, "ILIKE")
    }
    return super.printBinaryOp(node)
  }

  protected override printHelper(
    node: FunctionCallNode,
    helper: FunctionHelper,
  ): string | undefined {
    const [first, second] = node.args
    const part = (format: string, arg: ExpressionNode): string =>
      `CAST(strftime('${format}', ${this.printExpression(arg)}) AS INTEGER)`
    switch (helper) {
      case "left":
        return this.printNamed(node, "substr", [first!, { type: "literal", value: 1 }, second!])
      case "right": {
        const length = (second as LiteralNode).value as number
        return this.printNamed(node, "substr", [
          first!,
          { type: "literal", value: length === 0 ? 0 : -length },
          second!,
        ])
      }
      case "random":
        return "(abs(random() % 1000000007) / 1000000007.0)"
      case "trunc":
        if ((second as LiteralNode).value !== 0) {
          throw unsupportedForm(
            this.info,
            "trunc() with digits (SQLite's trunc() cuts to a whole number — scale the value, or use round())",
            ["pg", "mysql", "mariadb", "mssql"],
          )
        }
        return this.printNamed(node, "trunc", [first!])
      case "dateDiffDay": {
        const day = (arg: ExpressionNode): string => `julianday(date(${this.printExpression(arg)}))`
        return `CAST(${day(second!)} - ${day(first!)} AS INTEGER)`
      }
      case "dateDiffMonth": {
        const months = (arg: ExpressionNode): string =>
          `(${part("%Y", arg)} * 12 + ${part("%m", arg)})`
        return `(${months(second!)} - ${months(first!)})`
      }
      case "dateDiffYear":
        return `(${part("%Y", second!)} - ${part("%Y", first!)})`
      case "textRank":
        return `-bm25(${this.#ftsTable(searchOf(first))})`
      case "ftsHighlight": {
        const [column, start, stop] = node.args.slice(1).map((arg) => this.printExpression(arg))
        return `highlight(${this.#ftsTable(searchOf(first))}, ${column}, ${start}, ${stop})`
      }
      case "tsHeadline":
        throw new InvalidExpressionError(
          "highlight(column, search, { start, stop }) is the PostgreSQL form. On SQLite call highlight(search, { column, start, stop }).",
        )
    }
    return undefined
  }

  /** The table a column is of, when the statement reads it by its name and not as a query. */
  #tableOf(column: ExpressionNode | undefined): TableRefNode | undefined {
    if (column?.type !== "column_ref") return undefined
    for (let i = this.#sources.length - 1; i >= 0; i--) {
      const sources = this.#sources[i]!
      const source =
        column.table === undefined
          ? sources.length === 1
            ? sources[0]
            : undefined
          : sources.find(
              (s) => (s.alias ?? (s.type === "table_ref" ? s.name : "")) === column.table,
            )
      if (source !== undefined) return source.type === "table_ref" ? source : undefined
    }
    return undefined
  }

  /** The name bm25() and highlight() take: they do not resolve an alias. */
  #ftsTable(search: FullTextSearchNode): string {
    const table = this.#tableOf(search.columns[0])
    if (table !== undefined && (table.alias ?? table.name) === table.name) {
      return quoteIdentifier(table.name, this.dialect)
    }
    throw new InvalidExpressionError(
      "textRank() and highlight() need the search column of an FTS5 table that is in FROM without an alias: SQLite's bm25() and highlight() take the table's name.",
    )
  }

  protected override printFullTextSearch(node: FullTextSearchNode): string {
    if (node.mode === "web") assertFeature(this.info, "FTS_WEB_QUERY")
    const given = this.printExpression(node.query)
    // Each word becomes an FTS5 string, "like" "this", in which nothing is an operator.
    const query =
      node.mode === "boolean"
        ? given
        : `('"' || replace(replace(${given}, '"', '""'), ' ', '" "') || '"')`
    let result = `(${this.#match(node.columns, query)})`
    if (node.alias) {
      result += ` AS ${quoteAlias(node.alias, this.dialect)}`
    }
    return result
  }

  /** FTS5 takes one MATCH; several columns are a filter in its text, on the column named as the table. */
  #match(columns: readonly ExpressionNode[], query: string): string {
    const [first, ...others] = columns
    if (first === undefined) return `'*' MATCH ${query}`
    if (others.length === 0) return `${this.printExpression(first)} MATCH ${query}`
    const table = this.#tableOf(first)
    const names = columns.flatMap((c) =>
      c.type === "column_ref" && first.type === "column_ref" && c.table === first.table
        ? [`"${c.column.replaceAll('"', '""')}"`]
        : [],
    )
    if (table === undefined || names.length < columns.length) {
      throw new InvalidExpressionError(
        "textSearch() over several columns needs columns of one FTS5 table that the statement reads itself, not through a subquery: SQLite searches them with one MATCH on the table.",
      )
    }
    const hidden = quoteIdentifier(table.name, this.dialect)
    const owner =
      first.type === "column_ref" && first.table !== undefined
        ? `${quoteIdentifier(first.table, this.dialect)}.`
        : ""
    const filter = quoteStringLiteral(`{${names.join(" ")}} : (`, this.dialect)
    return `${owner}${hidden} MATCH (${filter} || ${query} || ')')`
  }

  /**
   * SQLite: `datetime(expr, '±N units')`. The modifier string is a
   * single argument with the sign and unit baked in. SQLite is
   * forgiving on singular vs plural (`'7 day'` and `'7 days'` both
   * parse); the printer uses the plural form for readability. The
   * resulting expression is a `TEXT` value in ISO-8601 format that
   * round-trips through the bare `datetime()` cast.
   *
   * Note: `expr` is expected to already be a SQLite datetime / date
   * string / Julian-day value — passing an integer epoch through here
   * silently coerces via SQLite's type-affinity rules, which may not
   * be what the caller wanted. The builder accepts any
   * `Expression<Date>` / `Col<Date>`; callers driving SQLite from a
   * portable codebase usually store datetimes as TEXT.
   */
  protected override printDateInterval(node: DateIntervalNode): string {
    const sign = node.amount < 0 ? "-" : "+"
    const magnitude = Math.abs(node.amount)
    const unitPlural = `${node.unit}s`
    const modifier = `'${sign}${magnitude} ${unitPlural}'`
    const inner = `datetime(${this.printExpression(node.expr)}, ${modifier})`
    return node.alias ? `${inner} AS ${quoteAlias(node.alias, this.dialect)}` : inner
  }
}
