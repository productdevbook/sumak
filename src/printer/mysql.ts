import type { MysqlHints, TableHints } from "../ast/hints.ts"
import { createSelectNode } from "../ast/nodes.ts"
import type {
  ArrayExprNode,
  ASTNode,
  BinaryOpNode,
  CTENode,
  CastNode,
  DateIntervalNode,
  DeleteNode,
  ExpressionNode,
  FrameSpec,
  FullTextSearchNode,
  FunctionCallNode,
  FunctionHelper,
  GroupingExprNode,
  InsertNode,
  IsJsonNode,
  JoinNode,
  NamedWindow,
  JsonFromNode,
  JsonShape,
  OrderByNode,
  QuantifiedExprNode,
  SelectNode,
  SetOperation,
  SubqueryNode,
  TableFunctionNode,
  UpdateNode,
  ValuesClauseNode,
  WindowFunctionNode,
} from "../ast/nodes.ts"
import { ASTWalker } from "../ast/walker.ts"
import { assertFeature } from "../dialect/features.ts"
import type { Dialect } from "../dialect/types.ts"
import { versionAtLeast } from "../dialect/version.ts"
import { InvalidExpressionError, UnsupportedDialectFeatureError } from "../errors.ts"
import type { CompiledQuery } from "../types.ts"
import { quoteAlias, quoteIdentifier, quoteTableRef } from "../utils/identifier.ts"
import { GUARD_PREFIX, hasCutAggregate, PACKET_COLUMN } from "../utils/json-aggregate.ts"
import { jsonPathLiteral } from "../utils/json-path.ts"
import { inNestedStatement } from "../utils/nested-statement.ts"
import { quoteStringLiteral } from "../utils/security.ts"
import { withFilterAsCase } from "./aggregate-filter.ts"
import { BasePrinter } from "./base.ts"
import { distinctOnAsRowNumber } from "./distinct-on.ts"
import { sourceJoins } from "./dml-sources.ts"
import { ExcludedRefs } from "./excluded.ts"
import { AGGREGATE_FUNCTIONS } from "./function-tables.ts"
import { ORDINAL, orderKeys, withoutName } from "./json-from.ts"
import { lowerBothSides } from "./like-insensitive.ts"
import {
  assertFrameKeys,
  assertNamedFrameKeys,
  needsNullKey,
  ordinalNullKey,
  withResolvedNullKeys,
} from "./order-nulls.ts"
import { rankedSelect } from "./ranked-select.ts"
import { assertRepeatable } from "./repeatable.ts"
import { hasDistinctOn } from "./set-operation.ts"
import type { PrintOptions } from "./types.ts"

const CONCAT_HINT = "/*+ SET_VAR(group_concat_max_len=4294967295) */"
const LEADING_VERB = /^\s*(?:select|insert|replace|update|delete)\b(?!\s*\/\*\+)/i

const PACKET: ExpressionNode = Object.freeze({
  type: "aliased_expr",
  expr: Object.freeze({ type: "raw", sql: "@@max_allowed_packet", params: [] }),
  alias: PACKET_COLUMN,
})

function selectingPacket(node: SelectNode): SelectNode {
  const columns = node.columns.length === 0 ? [{ type: "star" as const }] : node.columns
  const selected: SelectNode = { ...node, columns: [...columns, PACKET] }
  if (node.setOp) selected.setOp = operandsSelectingPacket(node.setOp)
  return selected
}

function operandsSelectingPacket(op: SetOperation): SetOperation {
  const query = selectingPacket(op.query)
  return op.left ? { ...op, query, left: operandsSelectingPacket(op.left) } : { ...op, query }
}

const JSON_TABLE_TYPES = {
  integer: "INT",
  number: "DOUBLE",
  text: "LONGTEXT",
  json: "JSON",
} as const

/** Finds an aggregate or a window function of one SELECT, not of the queries nested in it. */
class AggregateFinder extends ASTWalker {
  found = false

  override visitSelect(node: SelectNode): SelectNode {
    return node
  }

  override visitExpression(expr: ExpressionNode): ExpressionNode {
    if (
      expr.type === "window_function" ||
      (expr.type === "function_call" && AGGREGATE_FUNCTIONS.has(expr.name.toUpperCase()))
    ) {
      this.found = true
    }
    return super.visitExpression(expr)
  }
}

function aggregates(query: SelectNode): boolean {
  const finder = new AggregateFinder()
  for (const expr of [...query.columns, ...query.orderBy.map((o) => o.expr)]) {
    finder.visitExpression(expr)
  }
  return finder.found
}

/** @internal */
export class MysqlPrinter extends BasePrinter {
  #concatenates = false
  #hintPending = false

  constructor(dialect?: Dialect) {
    super("mysql", dialect)
  }

  /**
   * A bare string next to a DECIMAL column would be compared as a double. DATETIME and TIME
   * need their precision spelled out or CAST rounds to the second.
   */
  protected override printCast(node: CastNode): string {
    if (node.exact === undefined) return super.printCast(node)
    const expr = this.printExpression(node.expr)
    if (node.exact === "text") return `CAST(${expr} AS CHAR)`
    const type = node.dataType.toLowerCase()
    if (/^(?:datetime|timestamp)/.test(type)) return `CAST(${expr} AS DATETIME(6))`
    if (type.startsWith("time")) return `CAST(${expr} AS TIME(6))`
    const digits = /^(?:numeric|decimal)\s*(\([\d\s,]+\))?/.exec(type)
    if (digits) return `CAST(${expr} AS DECIMAL${digits[1] ?? ""})`
    return `CAST(${expr} AS DATE)`
  }

  private get mariadb(): boolean {
    return typeof this.info !== "string" && this.info.engine === "mariadb"
  }

  /**
   * Both servers cut `GROUP_CONCAT` at `group_concat_max_len` and only warn. On MySQL, where it is
   * 1024 bytes by default, a hint lifts it for the whole statement, subqueries and CTEs included. The
   * SELECT of a view gets none: there MySQL ignores the hint.
   */
  override print(node: ASTNode, options?: PrintOptions): CompiledQuery {
    if (this.mariadb) return this.printGuarded(node, options)
    this.#concatenates = false
    this.#hintPending = false
    const query = super.print(node, options)
    if (!this.#concatenates || inNestedStatement()) return query
    if (node.type === "raw") {
      const sql = query.sql.replace(LEADING_VERB, (verb) => `${verb} ${CONCAT_HINT}`)
      return { ...query, sql }
    }
    this.#hintPending = true
    return super.print(node, options)
  }

  /**
   * MariaDB cuts `GROUP_CONCAT` and a JSON aggregate at `max_allowed_packet` too, whatever
   * `group_concat_max_len` is set to. The statement lifts the first limit and returns the second,
   * so the rows can be checked against it.
   */
  private printGuarded(node: ASTNode, options?: PrintOptions): CompiledQuery {
    if (inNestedStatement()) return super.print(node, options)
    let guarded: ASTNode
    switch (node.type) {
      case "select":
        if (!hasCutAggregate(node)) return super.print(node, options)
        guarded = selectingPacket(node)
        break
      case "insert":
      case "update":
      case "delete":
        if (!hasCutAggregate(node)) return super.print(node, options)
        guarded =
          node.returning.length > 0 ? { ...node, returning: [...node.returning, PACKET] } : node
        break
      case "explain":
      case "raw":
        if (!hasCutAggregate(node)) return super.print(node, options)
        guarded = node
        break
      default:
        return super.print(node, options)
    }
    const query = super.print(guarded, options)
    return { ...query, sql: GUARD_PREFIX + query.sql }
  }

  protected override statementVerb(verb: string): string {
    if (!this.#hintPending) return verb
    this.#hintPending = false
    return `${verb} ${CONCAT_HINT}`
  }

  /** The hint counts only on the statement's own verb, which is printed after the CTEs. */
  protected override printCTEs(ctes: CTENode[]): string {
    const pending = this.#hintPending
    this.#hintPending = false
    try {
      return super.printCTEs(ctes)
    } finally {
      this.#hintPending = pending
    }
  }

  protected override printJsonValue(shape: JsonShape, sql: string): string {
    switch (shape) {
      case "float":
        return this.mariadb ? sql : `CAST(${sql} AS CHAR)`
      case "int64":
      case "numeric":
      case "time":
      case "text":
        return `CAST(${sql} AS CHAR)`
      case "binary":
        return `HEX(${sql})`
      default:
        return sql
    }
  }

  protected override printJsonFrom(node: JsonFromNode): string {
    if (this.mariadb) return this.#printFlatJson(node)
    const pairs = this.jsonOutputs(node).map(
      ({ name, shape }) =>
        `${quoteStringLiteral(name, "mysql")}, ${this.printJsonValue(shape, this.jsonColumn(name))}`,
    )
    const object = `JSON_OBJECT(${pairs.join(", ")})`
    if (node.kind === "object") return `(SELECT ${object} FROM ${this.printJsonRows(node, false)})`
    if (node.query.orderBy.length === 0) {
      return `(SELECT coalesce(JSON_ARRAYAGG(${object}), JSON_ARRAY()) FROM ${this.printJsonRows(node, false)})`
    }
    return `coalesce((SELECT JSON_ARRAYAGG(${object}) OVER (ORDER BY ${this.jsonColumn(ORDINAL)} ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) FROM ${this.printJsonRows(node, true)} LIMIT 1), JSON_ARRAY())`
  }

  /**
   * A derived table on MariaDB cannot read the outer row, so the rows are aggregated in the query
   * itself, and its ORDER BY and LIMIT move into the call.
   */
  #printFlatJson(node: JsonFromNode): string {
    const { query } = node
    if (query.withTies) {
      throw new UnsupportedDialectFeatureError(
        "mariadb",
        "WITH TIES in a query inside jsonArrayFrom() or jsonObjectFrom()",
      )
    }
    if (query.groupBy.length > 0 || query.having || query.ctes.length > 0 || aggregates(query)) {
      throw new UnsupportedDialectFeatureError(
        "mariadb",
        "GROUP BY, HAVING, an aggregate, a window function or a CTE in a query inside jsonArrayFrom() or jsonObjectFrom()",
      )
    }
    const pairs = this.jsonOutputs(node).map(({ name, shape }, i) => {
      const value = this.printExpression(withoutName(query.columns[i]!))
      return `${quoteStringLiteral(name, "mysql")}, ${this.printJsonValue(shape, value)}`
    })
    let call = `JSON_OBJECT(${pairs.join(", ")})`
    if (query.orderBy.length > 0) {
      call += ` ORDER BY ${orderKeys(query)
        .map((o) => this.printOrderBy(o))
        .join(", ")}`
    }
    if (query.limit) call += ` LIMIT ${this.printRowCount(query.limit, "limit")}`
    else if (query.offset) call += " LIMIT 18446744073709551615"
    if (query.offset) call += ` OFFSET ${this.printRowCount(query.offset, "offset")}`
    return this.nested({
      ...query,
      columns: [{ type: "raw", sql: `coalesce(JSON_ARRAYAGG(${call}), JSON_ARRAY())`, params: [] }],
      orderBy: [],
      limit: undefined,
      offset: undefined,
    })
  }

  private atLeast(since: string): boolean {
    return typeof this.info === "string" || versionAtLeast(this.info.version, since)
  }

  protected override printLockMode(mode: string): string {
    return this.mariadb && mode === "SHARE" ? "LOCK IN SHARE MODE" : super.printLockMode(mode)
  }

  /**
   * MySQL wants `VALUES ROW(…)`. MariaDB takes `VALUES (…)` and, from 11.8, a column list on a
   * derived table; before that the rows are a UNION ALL of SELECTs that name the columns.
   */
  protected override printValuesClause(node: ValuesClauseNode): string {
    const alias = quoteIdentifier(node.alias, this.dialect)
    const columns = node.columnAliases.map((c) => quoteIdentifier(c, this.dialect))
    const row = (cells: readonly ExpressionNode[]): string[] =>
      cells.map((e) => this.printExpression(e))
    if (!this.mariadb) {
      const rows = node.rows.map((r) => `ROW(${row(r).join(", ")})`).join(", ")
      return `(VALUES ${rows}) AS ${alias} (${columns.join(", ")})`
    }
    if (this.atLeast("11.8")) return super.printValuesClause(node)
    const selects = node.rows.map((r, i) => {
      const cells = row(r).map((c, j) => (i === 0 ? `${c} AS ${columns[j]}` : c))
      return `SELECT ${cells.join(", ")}`
    })
    return `(${selects.join(" UNION ALL ")}) AS ${alias}`
  }

  protected override printInsert(node: InsertNode): string {
    if (node.returning.length > 0) {
      assertFeature(this.info, "RETURNING")
    }
    if (node.onConflict) {
      throw new UnsupportedDialectFeatureError(
        "mysql",
        "ON CONFLICT (use onDuplicateKeyUpdate for MySQL)",
      )
    }
    if (node.insertMode && node.insertMode !== "INSERT") {
      // `INSERT OR IGNORE/REPLACE/…` is SQLite syntax. MySQL has
      // `INSERT IGNORE` / `REPLACE INTO` / `ON DUPLICATE KEY UPDATE`,
      // but the shapes are different enough that silent rewriting
      // would surprise callers. Refuse and point at the MySQL path.
      throw new UnsupportedDialectFeatureError(
        "mysql",
        `${node.insertMode} (SQLite-only syntax — use onDuplicateKeyUpdate, or raw \`INSERT IGNORE\` via sql.unsafe)`,
      )
    }
    if (node.overriding) {
      // MySQL has no `OVERRIDING` clause. AUTO_INCREMENT columns
      // accept user values directly, so this clause is also semantically
      // unnecessary — refuse with a hint rather than silently emit it.
      assertFeature(this.info, "INSERT_OVERRIDING")
    }

    if (node.ctes.length > 0 && !node.source) {
      throw new UnsupportedDialectFeatureError(
        "mysql",
        "WITH in front of INSERT … VALUES (MySQL takes a CTE only inside INSERT … SELECT: use fromSelect)",
      )
    }
    if (node.source && node.ctes.length > 0) {
      return this.printInsertWithCtes(node)
    }

    const { statement, updates, alias } = this.withRowAlias(node)

    // MySQL spells INSERT ... DEFAULT VALUES as an empty column list and an empty row.
    let sql = statement.defaultValues
      ? super
          .printInsert({ ...statement, defaultValues: false, columns: [], values: [[]] })
          .replace(/(\s+)VALUES \(\)$/, " ()$1VALUES ()")
      : super.printInsert(statement)

    if (alias !== undefined && !statement.source) sql += ` AS ${quoteAlias(alias, this.dialect)}`
    if (updates.length > 0) {
      const sets = updates
        .map((s) => `${quoteIdentifier(s.column, this.dialect)} = ${this.printExpression(s.value)}`)
        .join(", ")
      sql = this.joinClauses([sql, this.line(`ON DUPLICATE KEY UPDATE ${sets}`)])
    }
    if (node.returning.length > 0) {
      sql = this.joinClauses([sql, this.line(`RETURNING ${this.printReturning(node.returning)}`)])
    }

    return sql
  }

  /**
   * `excluded.c` is the row the statement tried to insert. MySQL reads it through a row alias after
   * the VALUES list, or through a derived table with a column list when the rows come from a
   * SELECT. MariaDB has neither, and an INSERT with no column list has no names to give the
   * derived table: both keep `VALUES(c)`. The alias is `new`, or `new_` if the target has that
   * name. With an alias in scope an unqualified column is ambiguous, so the stored row is read
   * through the target's own name.
   */
  private withRowAlias(node: InsertNode): {
    statement: InsertNode
    updates: readonly { column: string; value: ExpressionNode }[]
    alias: string | undefined
  } {
    const updates = node.onDuplicateKeyUpdate ?? []
    const statement = { ...node, returning: [] }
    if (this.mariadb || (node.source && node.columns.length === 0)) {
      const rewrite = new ExcludedRefs((ref) =>
        Object.freeze({
          type: "function_call",
          name: "VALUES",
          args: [Object.freeze({ type: "column_ref", column: ref.column })],
        } as FunctionCallNode),
      )
      return {
        statement,
        updates: updates.map((s) => ({ ...s, value: rewrite.visitExpression(s.value) })),
        alias: undefined,
      }
    }
    const probe = new ExcludedRefs((ref) => ref)
    for (const s of updates) probe.visitExpression(s.value)
    if (!probe.found) return { statement, updates, alias: undefined }

    const taken = new Set(
      [node.table.name, node.table.alias ?? node.table.name].map((n) => n.toLowerCase()),
    )
    let alias = "new"
    while (taken.has(alias.toLowerCase())) alias += "_"
    const rewrite = new ExcludedRefs(
      (ref) => Object.freeze({ type: "column_ref", table: alias, column: ref.column }),
      node.table.alias ?? node.table.name,
    )
    const rewritten = updates.map((s) => ({ ...s, value: rewrite.visitExpression(s.value) }))
    if (!node.source) return { statement, updates: rewritten, alias }
    return {
      statement: { ...statement, source: this.deriveSource(node, alias) },
      updates: rewritten,
      alias,
    }
  }

  private deriveSource(node: InsertNode, alias: string): SelectNode {
    const source = node.source!
    const derived: SubqueryNode = Object.freeze({
      type: "subquery",
      query: { ...source, ctes: [] },
      alias,
      columnAliases: [...node.columns],
    })
    return Object.freeze({
      ...createSelectNode(),
      columns: node.columns.map(
        (c) => Object.freeze({ type: "column_ref", table: alias, column: c }) as ExpressionNode,
      ),
      from: derived,
      ctes: source.ctes,
    })
  }

  private printInsertWithCtes(node: InsertNode): string {
    const source = node.source!
    return this.printInsert({
      ...node,
      ctes: [],
      source: { ...source, ctes: [...node.ctes, ...source.ctes] },
    })
  }

  protected override printGroupBy(items: readonly ExpressionNode[]): string {
    const only = items.length === 1 ? items[0] : undefined
    if (only?.type === "grouping" && only.kind === "rollup") {
      return `${only.sets
        .flat()
        .map((e) => this.printExpression(e))
        .join(", ")} WITH ROLLUP`
    }
    return super.printGroupBy(items)
  }

  protected override printGrouping(node: GroupingExprNode): string {
    if (node.kind === "rollup") {
      throw new UnsupportedDialectFeatureError(
        "mysql",
        "ROLLUP beside other GROUP BY items (MySQL prints it as GROUP BY … WITH ROLLUP, so it must be the only item)",
      )
    }
    return super.printGrouping(node)
  }

  protected override printSelect(select: SelectNode): string {
    if (hasDistinctOn(select)) {
      return this.printSelect(distinctOnAsRowNumber(select, this.engine))
    }
    if (select.withTies && !this.mariadb) return this.printSelect(rankedSelect(select, "mysql"))
    const node = this.withNullKeys(select)
    // MySQL 8.0 supports `FOR UPDATE` and `FOR SHARE` only. PG's finer-
    // grained lock modes (`NO KEY UPDATE`, `KEY SHARE`) are unknown to
    // MySQL — the base printer would emit `FOR NO KEY UPDATE` verbatim
    // and the server would reject it at parse. Point the caller at
    // the supported forms.
    if (node.lock && node.lock.mode !== "UPDATE" && node.lock.mode !== "SHARE") {
      throw new UnsupportedDialectFeatureError(
        "mysql",
        `FOR ${node.lock.mode} — MySQL supports only FOR UPDATE and FOR SHARE; use .forUpdate() or .forShare()`,
      )
    }
    if (node.offset && !node.limit) {
      return super.printSelect({
        ...node,
        limit: { type: "raw", sql: "18446744073709551615", params: [] },
      })
    }
    return super.printSelect(node)
  }

  /**
   * MySQL accepts a key that is not an output of SELECT DISTINCT only when it is one of its
   * expressions as a whole, and `x IS NULL` is not.
   */
  private withNullKeys(node: SelectNode): SelectNode {
    const resolved = withResolvedNullKeys(node)
    if (
      node.distinct &&
      !node.setOp &&
      !this.mariadb &&
      resolved.orderBy.some((key) => needsNullKey(key) && key.expr.type !== "column_ref")
    ) {
      throw new UnsupportedDialectFeatureError(
        "mysql",
        "NULLS FIRST/LAST on an expression in a SELECT DISTINCT (order an outer query instead)",
      )
    }
    return resolved
  }

  /**
   * MySQL multi-table UPDATE: `UPDATE t [JOIN t2 ON …] SET … WHERE …`.
   * There is no `FROM` clause — JOINs follow the target table directly, and
   * a `.from()` source is a CROSS JOIN.
   */
  protected override printUpdate(node: UpdateNode): string {
    const joins = sourceJoins(node.from, node.joins)
    if (node.returning.length > 0) {
      assertFeature(this.info, "RETURNING_UPDATE")
      if (joins.length > 0) {
        throw new UnsupportedDialectFeatureError("mariadb", "RETURNING on a multi-table UPDATE")
      }
    }
    if (node.ctes.length > 0) assertFeature(this.info, "WITH_BEFORE_UPDATE_DELETE")
    if (joins.length === 0) return super.printUpdate(node)

    if ((node.orderBy && node.orderBy.length > 0) || node.limit) {
      throw new UnsupportedDialectFeatureError(
        "mysql",
        "ORDER BY / LIMIT on a multi-table UPDATE (MySQL refuses them when the UPDATE has a JOIN)",
      )
    }

    const parts: string[] = []
    if (node.ctes.length > 0) parts.push(this.printCTEs(node.ctes))

    parts.push(this.line(this.statementVerb("UPDATE")), this.printTableRef(node.table))
    for (const join of joins) parts.push(this.line(this.printJoin(join)))

    const target = node.table.alias
      ? quoteAlias(node.table.alias, this.dialect)
      : quoteTableRef(node.table.name, this.dialect, node.table.schema, node.table.catalog)
    parts.push(this.line("SET"))
    const sets = node.set.map(
      (s) =>
        `${target}.${quoteIdentifier(s.column, this.dialect)} = ${this.printExpression(s.value)}`,
    )
    parts.push(sets.join(", "))

    if (node.where) parts.push(this.line("WHERE"), this.printExpression(node.where))

    return this.joinClauses(parts)
  }

  protected override printHelper(
    node: FunctionCallNode,
    helper: FunctionHelper,
  ): string | undefined {
    const [first, second] = node.args
    const signed = (sql: string): string => `CAST(${sql} AS SIGNED)`
    const year = (arg: ExpressionNode): string => `YEAR(${this.printExpression(arg)})`
    const months = (arg: ExpressionNode): string =>
      signed(`${year(arg)} * 12 + MONTH(${this.printExpression(arg)})`)
    switch (helper) {
      case "lpad":
      case "rpad":
      case "left":
      case "right":
      case "repeat":
        return this.printNamed(node, helper.toUpperCase())
      case "random":
        return "rand()"
      case "trunc":
        return this.printNamed(node, "TRUNCATE")
      case "dateDiffDay":
        return this.printNamed(node, "DATEDIFF", [second!, first!])
      // YEAR() is unsigned: a negative difference would be out of range.
      case "dateDiffMonth":
        return `(${months(second!)} - ${months(first!)})`
      case "dateDiffYear":
        return `(${signed(year(second!))} - ${signed(year(first!))})`
      case "jsonContains":
        return this.printNamed(node, "JSON_CONTAINS")
    }
    return undefined
  }

  protected override printFullTextSearch(node: FullTextSearchNode): string {
    if (node.mode === "web") assertFeature(this.info, "FTS_WEB_QUERY")
    const cols = node.columns.map((c) => this.printExpression(c)).join(", ")
    const query = this.printExpression(node.query)
    let mode = ""
    if (node.mode === "boolean") mode = " IN BOOLEAN MODE"
    else if (node.mode === "expansion") mode = " WITH QUERY EXPANSION"
    else if (node.mode === "natural") mode = " IN NATURAL LANGUAGE MODE"
    let result = `MATCH(${cols}) AGAINST(${query}${mode})`
    if (node.alias) {
      result += ` AS ${quoteAlias(node.alias, this.dialect)}`
    }
    return result
  }

  /**
   * MySQL does not support the `GROUPS` window frame mode (it's a PG 11+
   * / SQLite 3.28+ feature). Refuse instead of emitting invalid SQL.
   * It also rejects the SQL:2011 `EXCLUDE` clause; the matrix entry
   * `FRAME_EXCLUDE` is the single source of truth for that guard.
   */
  protected override printFrameSpec(frame: FrameSpec): string {
    if (frame.kind === "GROUPS") {
      throw new UnsupportedDialectFeatureError("mysql", "GROUPS window frame (use ROWS or RANGE)")
    }
    if (frame.exclude !== undefined) {
      assertFeature(this.info, "FRAME_EXCLUDE")
    }
    return super.printFrameSpec(frame)
  }

  /** MySQL has no `ARRAY[...]` literal syntax. Use `JSON_ARRAY()` or raw SQL. */
  protected override printArrayExpr(_node: ArrayExprNode): string {
    throw new UnsupportedDialectFeatureError(
      "mysql",
      "ARRAY[...] literal (use JSON_ARRAY(...) or raw SQL for MySQL)",
    )
  }

  /**
   * MySQL 8 allows `ANY/ALL (SELECT ...)` but not `ANY/ALL (ARRAY[...])`
   * nor `ANY/ALL (?)` bound to an array param. The subquery form goes
   * through verbatim; any other operand is rejected here so the
   * error surfaces at compile time rather than as a mysql syntax
   * error at runtime.
   */
  protected override printQuantified(node: QuantifiedExprNode): string {
    if (node.operand.type !== "subquery") {
      assertFeature(this.info, "QUANTIFIED_ARRAY")
    }
    return super.printQuantified(node)
  }

  /** MySQL does not implement ANSI `MERGE`; use INSERT ... ON DUPLICATE KEY UPDATE. */
  protected override printMerge(_node: import("../ast/nodes.ts").MergeNode): string {
    throw new UnsupportedDialectFeatureError(
      "mysql",
      "MERGE INTO (use INSERT ... ON DUPLICATE KEY UPDATE on MySQL)",
    )
  }

  /**
   * MySQL uses `EXPLAIN [ANALYZE] [FORMAT=X] <stmt>` — no parens around
   * FORMAT, equals sign. Supported formats: TRADITIONAL, JSON, TREE.
   * PG's YAML/XML don't exist on MySQL; reject them. ANALYZE is 8.0.18+.
   */
  protected override printExplain(node: import("../ast/nodes.ts").ExplainNode): string {
    const parts: string[] = ["EXPLAIN"]
    if (node.analyze) {
      assertFeature(this.info, "EXPLAIN_ANALYZE")
      parts.push("ANALYZE")
    }
    if (node.format === "TREE") assertFeature(this.info, "EXPLAIN_TREE")
    if (node.format === "JSON") assertFeature(this.info, "EXPLAIN_JSON")
    if (node.format) {
      if (node.format === "YAML" || node.format === "XML") {
        throw new UnsupportedDialectFeatureError(
          "mysql",
          `EXPLAIN (FORMAT ${node.format}) — MySQL supports TRADITIONAL, JSON, TREE only`,
        )
      }
      // MySQL 8.0.18–8.0.31 disallow FORMAT with ANALYZE entirely;
      // 8.0.32+ allows FORMAT=TREE with ANALYZE but still not JSON /
      // TRADITIONAL. Refuse the non-TREE combos rather than silently
      // emit SQL the server rejects.
      if (node.analyze && node.format !== "TREE") {
        throw new UnsupportedDialectFeatureError(
          "mysql",
          `EXPLAIN ANALYZE FORMAT=${node.format} — MySQL only supports FORMAT=TREE with ANALYZE`,
        )
      }
      parts.push(`FORMAT=${node.format}`)
    }
    // Route through printNode on `this` so dialect-specific statement
    // printers (printSelect, printUpdate, etc.) apply to the nested SQL.
    parts.push(this.line(this.printNode(node.statement)))
    return this.joinClauses(parts)
  }

  /**
   * MySQL `->` / `->>` require the RHS to be a JSONPath starting with
   * `$` (e.g. `data->'$.name'`, `data->'$[0]'`). The base printer emits
   * PG's bare-key form (`data->'name'`), which MySQL rejects with
   * `ER_INVALID_JSON_PATH`. Rewrite the path literal here.
   *
   * Note on cross-dialect semantics: if a caller passes `at("a.b")` the
   * MySQL form becomes `$.a.b` — a two-level JSONPath. On PG the same
   * node emits `data->'a.b'` — a literal single key. Sumak treats
   * `.at(path)` as "the user-supplied JSON selector string"; dotted
   * keys are rare and chaining (`.at("a").at("b")`) is the
   * recommended portable form. Use `#>` with a segment array for
   * path traversal (PG only).
   *
   * `#>` / `#>>` path operators are PG-specific — reject with a pointer
   * at JSON_EXTRACT.
   */
  protected override printJsonAccess(node: import("../ast/nodes.ts").JsonAccessNode): string {
    if (node.operator === "#>" || node.operator === "#>>") {
      throw new UnsupportedDialectFeatureError(
        "mysql",
        `${node.operator} JSON path operator — use JSON_EXTRACT(expr, '$.a.b') or chained '->' on MySQL`,
      )
    }
    assertFeature(this.info, "JSON_ARROW")
    const pathLiteral = jsonPathLiteral(node.path, "mysql")
    const result = `${this.printExpression(node.expr)}${node.operator}${pathLiteral}`
    return node.alias ? `${result} AS ${quoteAlias(node.alias, this.dialect)}` : result
  }

  /** MySQL does not support `DELETE … RETURNING` — PG / SQLite 3.35+ only. */
  protected override printDelete(node: DeleteNode): string {
    const joins = sourceJoins(node.using, node.joins)
    if (node.returning.length > 0) {
      assertFeature(this.info, "RETURNING_DELETE")
      if (joins.length > 0) {
        throw new UnsupportedDialectFeatureError("mariadb", "RETURNING on a multi-table DELETE")
      }
    }
    if (node.ctes.length > 0) assertFeature(this.info, "WITH_BEFORE_UPDATE_DELETE")
    // MySQL multi-table DELETE: target alias/name precedes FROM.
    //   DELETE t FROM t INNER JOIN u ON ... WHERE ...
    // The base printer emits `DELETE FROM t INNER JOIN u ...` which
    // MySQL rejects at parse.
    if (joins.length > 0) {
      if ((node.orderBy && node.orderBy.length > 0) || node.limit) {
        throw new UnsupportedDialectFeatureError(
          "mysql",
          "ORDER BY / LIMIT on a multi-table DELETE (MySQL refuses them when the DELETE has a JOIN)",
        )
      }
      const parts: string[] = []
      if (node.ctes.length > 0) parts.push(this.printCTEs(node.ctes))
      const tableName = node.table.alias ?? node.table.name
      parts.push(this.line(this.statementVerb("DELETE")), quoteIdentifier(tableName, this.dialect))
      parts.push(this.line("FROM"), this.printTableRef(node.table))
      for (const join of joins) parts.push(this.line(this.printJoin(join)))
      if (node.where) parts.push(this.line("WHERE"), this.printExpression(node.where))
      return this.joinClauses(parts)
    }
    return super.printDelete(node)
  }

  protected override printTableFunction(source: TableFunctionNode): string {
    if (source.fn !== "json_elements") return super.printTableFunction(source)
    const type = JSON_TABLE_TYPES[source.element ?? "json"]
    return `JSON_TABLE(${this.printExpression(source.args[0]!)}, '$[*]' COLUMNS (value ${type} PATH '$')) ${this.sourceAlias(source)}`
  }

  protected override printTableHints(hints: TableHints): string {
    const clause = (keyword: string, names: MysqlHints["useIndex"]): string[] =>
      names === undefined
        ? []
        : [`${keyword} INDEX (${names.map((n) => quoteIdentifier(n, this.dialect)).join(", ")})`]
    return [
      ...clause("USE", hints.mysql?.useIndex),
      ...clause("FORCE", hints.mysql?.forceIndex),
      ...clause("IGNORE", hints.mysql?.ignoreIndex),
    ].join(" ")
  }

  /**
   * MySQL has no `FULL OUTER JOIN` — it requires `UNION` of LEFT + RIGHT
   * joins. Refuse rather than emit invalid SQL.
   */
  protected override printJoin(node: JoinNode): string {
    if (node.lateral && node.table.type === "table_function") {
      return super.printJoin({ ...node, lateral: false })
    }
    if (node.lateral) assertFeature(this.info, "LATERAL_JOIN")
    if (node.joinType === "FULL") {
      throw new UnsupportedDialectFeatureError(
        "mysql",
        "FULL JOIN (union a LEFT JOIN with a RIGHT JOIN instead)",
      )
    }
    return super.printJoin(node)
  }

  /**
   * MySQL has no `IS DISTINCT FROM` / `ILIKE` operators. Rewrite the
   * null-safe comparisons to `<=>` (or `NOT (a <=> b)`) and `ILIKE` to
   * `LIKE` on both sides lower-cased, which holds on any collation.
   */
  protected override printBinaryOp(node: BinaryOpNode): string {
    if (node.op === "IS NOT DISTINCT FROM") {
      return `(${this.printExpression(node.left)} <=> ${this.printExpression(node.right)})`
    }
    if (node.op === "IS DISTINCT FROM") {
      return `(NOT (${this.printExpression(node.left)} <=> ${this.printExpression(node.right)}))`
    }
    if (node.op === "ILIKE" || node.op === "NOT ILIKE") {
      return super.printBinaryOp(lowerBothSides(node, this.engine))
    }
    return super.printBinaryOp(node)
  }

  /** MySQL has no `NULLS FIRST / LAST`: the position it does not use by itself is a key in front. */
  protected override printOrderBy(node: OrderByNode): string {
    if (!needsNullKey(node)) return super.printOrderBy({ ...node, nulls: undefined })
    if (node.expr.type === "literal") throw ordinalNullKey(this.engine)
    assertRepeatable(node.expr, "A sort key with NULLS FIRST/LAST")
    const isNull = `${this.printExpression(node.expr)} IS NULL${node.direction === "DESC" ? " DESC" : ""}`
    return `${isNull}, ${this.printExpression(node.expr)} ${node.direction}`
  }

  protected override printWindowFunction(node: WindowFunctionNode): string {
    assertFrameKeys(node.orderBy, node.frame, this.engine)
    return super.printWindowFunction(node)
  }

  protected override printNamedWindows(windows: NamedWindow[]): string {
    assertNamedFrameKeys(windows, this.engine)
    return super.printNamedWindows(windows)
  }

  /**
   * MySQL has no `<aggregate> FILTER (WHERE ...)`: the condition becomes a
   * `CASE` in the argument. Functions that exist under another name or shape
   * print that form; the ones with no exact equivalent are refused by
   * `FUNCTION_FEATURES` before this runs.
   */
  protected override printDialectFunction(
    node: FunctionCallNode,
    upper: string,
  ): string | undefined {
    if (node.filter) return this.printFunctionCall(withFilterAsCase(node, this.engine))
    if (node.extractField !== undefined) return this.printMysqlExtract(node)
    switch (upper) {
      // MySQL's LENGTH counts bytes; CHAR_LENGTH counts characters like PG and SQLite.
      case "LENGTH":
        return this.printCallBody({ ...node, name: "CHAR_LENGTH" })
      // MySQL's STDDEV / VARIANCE are the population forms; the standard ones are sample.
      case "STDDEV":
        return this.printCallBody({ ...node, name: "STDDEV_SAMP" })
      case "VARIANCE":
        return this.printCallBody({ ...node, name: "VAR_SAMP" })
      case "LOG":
        // MySQL's single-arg LOG(x) is the natural log; sumak's log(x) is base 10.
        return node.args.length === 1 ? this.printCallBody({ ...node, name: "LOG10" }) : undefined
      case "JSON_AGG":
        return this.printCallBody({ ...node, name: "JSON_ARRAYAGG" })
      case "JSON_BUILD_OBJECT":
        return this.printCallBody({ ...node, name: "JSON_OBJECT" })
      case "JSON_EXISTS": {
        const [doc, path] = node.args
        if (!doc || !path || node.args.length !== 2) {
          throw new InvalidExpressionError(
            "JSON_EXISTS requires exactly two arguments (document, path)",
          )
        }
        return this.withAlias(
          node,
          `JSON_CONTAINS_PATH(${this.printExpression(doc)}, 'one', ${this.printExpression(path)})`,
        )
      }
      case "STRING_AGG":
        return this.printGroupConcat(node)
      case "GROUP_CONCAT":
        this.#concatenates = true
        return undefined
      case "SESSION_USER":
      case "SYSTEM_USER":
        return node.args.length === 0 ? this.withAlias(node, `${upper}()`) : undefined
    }
    return undefined
  }

  private printGroupConcat(node: FunctionCallNode): string {
    this.#concatenates = true
    const [expr, separator] = node.args
    if (!expr || !separator || node.args.length !== 2) {
      throw new InvalidExpressionError(
        "STRING_AGG requires exactly two arguments (expression, separator)",
      )
    }
    if (separator.type !== "literal" || typeof separator.value !== "string") {
      throw new UnsupportedDialectFeatureError(
        "mysql",
        "STRING_AGG with a separator that is not a string literal (GROUP_CONCAT's SEPARATOR cannot be a parameter)",
      )
    }
    let inner = `${node.distinct ? "DISTINCT " : ""}${this.printExpression(expr)}`
    if (node.orderBy && node.orderBy.length > 0) {
      inner += ` ORDER BY ${node.orderBy.map((o) => this.printOrderBy(o)).join(", ")}`
    }
    inner += ` SEPARATOR ${this.printLiteral(separator)}`
    return this.withAlias(node, `GROUP_CONCAT(${inner})`)
  }

  /**
   * `EXTRACT` takes YEAR / QUARTER / MONTH / DAY / HOUR / MINUTE / SECOND
   * as written; WEEK, DOW, DOY, ISODOW and ISOYEAR have functions that give
   * the same number as PostgreSQL's field. The other fields are refused.
   * SECOND is the whole second (PG's includes the fraction).
   */
  private printMysqlExtract(node: FunctionCallNode): string {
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
        return this.withAlias(node, `EXTRACT(${field} FROM ${x()})`)
      case "WEEK":
        return this.withAlias(node, `WEEK(${x()}, 3)`)
      case "DOW":
        return this.withAlias(node, `(DAYOFWEEK(${x()}) - 1)`)
      case "DOY":
        return this.withAlias(node, `DAYOFYEAR(${x()})`)
      case "ISODOW":
        return this.withAlias(node, `(WEEKDAY(${x()}) + 1)`)
      case "ISOYEAR":
        return this.withAlias(node, `(YEARWEEK(${x()}, 3) DIV 100)`)
    }
    throw new UnsupportedDialectFeatureError("mysql", `EXTRACT(${field} FROM …)`)
  }

  protected override printIsJson(node: IsJsonNode): string {
    if (node.kind !== undefined && node.kind !== "value") assertFeature(this.info, "IS_JSON_KIND")
    const valid = `JSON_VALID(${this.printExpression(node.expr)})`
    return node.negated ? `(NOT ${valid})` : valid
  }

  /**
   * MySQL: `DATE_ADD(expr, INTERVAL N UNIT)` / `DATE_SUB(expr,
   * INTERVAL N UNIT)`. Unit keyword is uppercased and singular
   * (`DAY`, `MONTH`, …) per the MySQL grammar — `DAYS` would parse as
   * an identifier and `INTERVAL 7 DAYS` is a syntax error.
   *
   * Choice of `DATE_ADD` vs `DATE_SUB` is purely cosmetic — both
   * accept negative intervals — but emitting `DATE_SUB(expr, INTERVAL
   * 7 DAY)` for a negative amount reads more naturally than
   * `DATE_ADD(expr, INTERVAL -7 DAY)`. The result is byte-identical at
   * the planner level.
   */
  protected override printDateInterval(node: DateIntervalNode): string {
    const fn = node.amount < 0 ? "DATE_SUB" : "DATE_ADD"
    const magnitude = Math.abs(node.amount)
    const unitKeyword = node.unit.toUpperCase()
    const inner = `${fn}(${this.printExpression(node.expr)}, INTERVAL ${magnitude} ${unitKeyword})`
    return node.alias ? `${inner} AS ${quoteAlias(node.alias, this.dialect)}` : inner
  }
}
