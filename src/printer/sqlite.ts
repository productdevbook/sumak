import type {
  ArrayExprNode,
  BinaryOpNode,
  DateIntervalNode,
  DeleteNode,
  FullTextSearchNode,
  InsertNode,
  JoinNode,
  QuantifiedExprNode,
  SelectNode,
  UpdateNode,
} from "../ast/nodes.ts"
import { assertFeature } from "../dialect/features.ts"
import { UnsupportedDialectFeatureError } from "../errors.ts"
import { quoteIdentifier } from "../utils/identifier.ts"
import { escapeStringLiteral } from "../utils/security.ts"
import { BasePrinter } from "./base.ts"

export class SqlitePrinter extends BasePrinter {
  constructor() {
    super("sqlite")
  }

  protected override printSelect(node: SelectNode): string {
    if (node.distinctOn) {
      assertFeature("sqlite", "DISTINCT_ON")
    }
    if (node.lock) {
      assertFeature("sqlite", "FOR_UPDATE")
    }
    if (node.offset && !node.limit) {
      return super.printSelect({ ...node, limit: { type: "raw", sql: "-1", params: [] } })
    }
    return super.printSelect(node)
  }

  /**
   * SQLite does not support `LATERAL`. Reject instead of silently emitting
   * `INNER JOIN LATERAL (...)` which the driver would then reject at
   * execution time with a confusing generic error.
   */
  protected override printJoin(node: JoinNode): string {
    if (node.lateral) {
      assertFeature("sqlite", "LATERAL_JOIN")
    }
    return super.printJoin(node)
  }

  protected override printInsert(node: InsertNode): string {
    if (node.ctes.some((c) => c.recursive)) {
      throw new UnsupportedDialectFeatureError(
        "sqlite",
        "WITH RECURSIVE in INSERT (SQLite allows recursive CTEs only in SELECT)",
      )
    }
    if (node.overriding) {
      // SQLite has no OVERRIDING clause and no SQL-standard identity
      // columns either — `INTEGER PRIMARY KEY` rowid columns accept
      // user-supplied values directly, so the clause is unnecessary
      // and would not parse.
      assertFeature("sqlite", "INSERT_OVERRIDING")
    }
    return super.printInsert(node)
  }

  protected override printUpdate(node: UpdateNode): string {
    if (node.ctes.some((c) => c.recursive)) {
      throw new UnsupportedDialectFeatureError(
        "sqlite",
        "WITH RECURSIVE in UPDATE (SQLite allows recursive CTEs only in SELECT)",
      )
    }
    return super.printUpdate(node)
  }

  protected override printDelete(node: DeleteNode): string {
    if (node.ctes.some((c) => c.recursive)) {
      throw new UnsupportedDialectFeatureError(
        "sqlite",
        "WITH RECURSIVE in DELETE (SQLite allows recursive CTEs only in SELECT)",
      )
    }
    // SQLite has no multi-table DELETE (no USING, no JOIN). Reject
    // rather than silently emit SQL the parser rejects.
    if (node.using || node.joins.length > 0) {
      throw new UnsupportedDialectFeatureError(
        "sqlite",
        "multi-table DELETE (SQLite has no USING / JOIN on DELETE — rewrite as DELETE FROM t WHERE id IN (SELECT ...))",
      )
    }
    return super.printDelete(node)
  }

  /** SQLite has no `ARRAY[...]` literal syntax. */
  protected override printArrayExpr(_node: ArrayExprNode): string {
    throw new UnsupportedDialectFeatureError(
      "sqlite",
      "ARRAY[...] literal (SQLite has no array literal — use JSON arrays or raw SQL)",
    )
  }

  /**
   * SQLite has no SQL:2016 `IS JSON` predicate. The `json_valid(expr)`
   * function tests for *string* validity but has different semantics
   * (no kind constraint, doesn't accept native JSON inputs) so we
   * refuse rather than silently rewrite.
   */
  protected override printIsJson(_node: import("../ast/nodes.ts").IsJsonNode): string {
    assertFeature("sqlite", "IS_JSON_PREDICATE")
    return "" // unreachable — assertFeature throws
  }

  /** SQLite has no ANY/ALL quantified comparison. */
  protected override printQuantified(_node: QuantifiedExprNode): string {
    assertFeature("sqlite", "QUANTIFIED_SUBQUERY")
    return "" // unreachable — assertFeature throws
  }

  /** SQLite does not implement ANSI `MERGE`; use INSERT ... ON CONFLICT DO UPDATE. */
  protected override printMerge(_node: import("../ast/nodes.ts").MergeNode): string {
    throw new UnsupportedDialectFeatureError(
      "sqlite",
      "MERGE INTO (use INSERT ... ON CONFLICT DO UPDATE on SQLite)",
    )
  }

  /**
   * SQLite `->` / `->>` (3.38+) require the RHS to be a JSONPath
   * starting with `$` (`data->'$.name'`, `data->'$[0]'`). The base
   * printer emits PG's bare-key form, which SQLite rejects. Rewrite
   * the path literal here. `#>` / `#>>` are PG-specific — reject.
   */
  protected override printJsonAccess(node: import("../ast/nodes.ts").JsonAccessNode): string {
    if (node.operator === "#>" || node.operator === "#>>") {
      throw new UnsupportedDialectFeatureError(
        "sqlite",
        `${node.operator} JSON path operator — use json_extract(expr, '$.a.b') or chained '->' on SQLite`,
      )
    }
    const seg = /^\d+$/.test(node.path) ? `[${node.path}]` : `.${node.path}`
    const pathLiteral = `'$${escapeStringLiteral(seg)}'`
    const result = `${this.printExpression(node.expr)}${node.operator}${pathLiteral}`
    return node.alias ? `${result} AS ${quoteIdentifier(node.alias, this.dialect)}` : result
  }

  /**
   * SQLite's `EXPLAIN` returns bytecode opcodes (rarely what users
   * want); `EXPLAIN QUERY PLAN` is the form most callers mean. Neither
   * accepts `ANALYZE` or `(FORMAT …)` — both PG-specific. Reject the
   * PG options and point at raw SQL for the two SQLite forms.
   */
  protected override printExplain(node: import("../ast/nodes.ts").ExplainNode): string {
    if (node.analyze) {
      throw new UnsupportedDialectFeatureError(
        "sqlite",
        "EXPLAIN ANALYZE (SQLite has no equivalent — use EXPLAIN QUERY PLAN via raw SQL)",
      )
    }
    if (node.format) {
      throw new UnsupportedDialectFeatureError(
        "sqlite",
        "EXPLAIN (FORMAT ...) (SQLite only supports bare EXPLAIN and EXPLAIN QUERY PLAN)",
      )
    }
    return super.printExplain(node)
  }

  /**
   * SQLite has no scalar `GREATEST` / `LEAST`; `MAX(a, b, …)` /
   * `MIN(a, b, …)` with multiple arguments act as the scalar form
   * (the same names overload as aggregates when given one arg). Rewrite.
   * Note: SQLite's `MAX(a, NULL)` returns NULL while PG `GREATEST` skips
   * NULLs — callers relying on NULL-skipping semantics should use
   * `COALESCE(a, b)` explicitly.
   */
  protected override printFunctionCall(node: import("../ast/nodes.ts").FunctionCallNode): string {
    const upper = node.name.toUpperCase()
    // SQLite has no ordered-set aggregates — `PERCENTILE_CONT(0.5)
    // WITHIN GROUP (ORDER BY x)` is rejected at parse time. Trap the
    // misuse here so the failure points at the builder call, not the
    // driver. Note: the `withinGroup` slot is the canonical signal;
    // the function name alone isn't, because a UDF could shadow.
    if (node.withinGroup && node.withinGroup.length > 0) {
      assertFeature("sqlite", "ORDERED_SET_AGGREGATES")
    }
    // SQLite has no SQL:2016 `JSON_VALUE` — `json_extract(expr,
    // '$.path')` is the closest, but it differs on path grammar and
    // on the missing-vs-null semantics. Refuse the standard name so
    // callers explicitly pick the SQLite-idiomatic form. Bare
    // `JSON_VALUE(...)` without `RETURNING` is also refused.
    if (upper === "JSON_VALUE") {
      assertFeature("sqlite", "JSON_VALUE_FN")
    }
    // SQLite has no SQL:2016 `JSON_QUERY` / `JSON_EXISTS` either —
    // `json_extract` returns the JSON sub-document on a path hit and
    // NULL on a miss, so it conflates the two semantics. Refuse the
    // standard names so callers explicitly pick the SQLite-idiomatic
    // form (`json_extract` for sub-doc extraction, `json_extract(expr,
    // path) IS NOT NULL` for existence).
    if (upper === "JSON_QUERY") {
      assertFeature("sqlite", "JSON_QUERY_FN")
    }
    if (upper === "JSON_EXISTS") {
      assertFeature("sqlite", "JSON_EXISTS_FN")
    }
    // SQLite has no `DATE_TRUNC` / `AGE` — `strftime('%Y-%m-01', ts)`
    // is the truncation idiom, and interval-style differences are
    // computed via `julianday()`. Refuse the standard names so the
    // failure points at the builder call, not a generic SQLite
    // "no such function" at execution.
    if (upper === "DATE_TRUNC") {
      assertFeature("sqlite", "DATE_TRUNC_FN")
    }
    if (upper === "AGE") {
      assertFeature("sqlite", "AGE_FN")
    }
    // SQLite has no `CORR`, `COVAR_*`, or `REGR_*` linear-regression
    // aggregates. The univariate stats (`STDDEV`/`VARIANCE` and the
    // explicit `_POP`/`_SAMP` forms) are available in modern builds via
    // sqlite3's stat extension and pass through. Refuse the regression
    // names so the failure points at the builder call, not a generic
    // SQLite "no such function" at execution.
    if (
      upper === "CORR" ||
      upper === "COVAR_POP" ||
      upper === "COVAR_SAMP" ||
      upper === "REGR_SLOPE" ||
      upper === "REGR_INTERCEPT" ||
      upper === "REGR_R2"
    ) {
      assertFeature("sqlite", "LINEAR_REGRESSION_AGG")
    }
    // SQLite's regex story is the `REGEXP` operator (only when the
    // regexp extension is loaded). It has *no* `REGEXP_LIKE`,
    // `REGEXP_MATCHES`, or `REGEXP_SUBSTR` function — emitting the
    // standard names would parse-fail or, worse, silently match a
    // user-defined function with a colliding name. Refuse so the
    // failure points at the builder call. `REGEXP_REPLACE` is
    // allowed through (it exists on modern SQLite builds with the
    // regexp extension and on the matching SQLite-extra builds).
    if (upper === "REGEXP_LIKE") {
      assertFeature("sqlite", "REGEXP_LIKE_FN")
    }
    if (upper === "REGEXP_MATCHES") {
      assertFeature("sqlite", "REGEXP_MATCHES_FN")
    }
    if (upper === "REGEXP_SUBSTR") {
      assertFeature("sqlite", "REGEXP_SUBSTR_FN")
    }
    // SQLite has no `OVERLAY` — there's no native substring-replace
    // by position. (The standard idiom on SQLite is `SUBSTR(target, 1,
    // from - 1) || replacement || SUBSTR(target, from + count)`, but
    // there's no single function that expresses it.) Refuse so the
    // failure points at the builder call. The base printer also catches
    // the marked-overlay form via OVERLAY_FN, but a bare `sqlFn("OVERLAY",
    // ...)` (comma-arg form) would slip past — gate on the function name
    // here too.
    if (upper === "OVERLAY") {
      assertFeature("sqlite", "OVERLAY_FN")
    }
    // SQLite has no built-in `PI()` (no math constants at all). It
    // does, however, ship `LN` / `LOG` / `EXP` / `SIN` / `COS` /
    // `TAN` / `DEGREES` / `RADIANS` since 3.35, so those pass through.
    // Older SQLite engines will surface a driver-level "no such
    // function" error — sumak's supported SQLite version is 3.35+.
    if (upper === "PI" && node.args.length === 0) {
      assertFeature("sqlite", "PI_FN")
    }
    // SQLite has no first-class array type. The PG array helpers either
    // don't exist or would silently match a user-defined function with
    // the same name. Refuse via the single `PG_ARRAY_FNS` flag so the
    // failure points at the builder call. Use the json1 functions
    // (`json_array`, `json_array_length`, `json_each`, …) on SQLite when
    // you really want an array shape.
    if (
      upper === "ARRAY_APPEND" ||
      upper === "ARRAY_PREPEND" ||
      upper === "ARRAY_CAT" ||
      upper === "ARRAY_LENGTH" ||
      upper === "ARRAY_POSITIONS" ||
      upper === "ARRAY_POSITION" ||
      upper === "ARRAY_REMOVE" ||
      upper === "ARRAY_REPLACE" ||
      upper === "ARRAY_TO_STRING" ||
      upper === "UNNEST"
    ) {
      assertFeature("sqlite", "PG_ARRAY_FNS")
    }
    // SQLite gained `BIT_AND` / `BIT_OR` as aggregate functions in 3.44
    // (via the math extension build). `BIT_XOR` does not exist on
    // SQLite — refuse via the dedicated flag. `BIT_AND` / `BIT_OR`
    // pass through to the base printer.
    if (upper === "BIT_XOR") {
      assertFeature("sqlite", "BIT_XOR_AGG")
    }
    // Only rewrite with 2+ args. Single-arg `MAX(expr)` / `MIN(expr)`
    // on SQLite is the AGGREGATE form, not the scalar — rewriting
    // `GREATEST(x)` (however degenerate) to `MAX(x)` would silently
    // collapse rows into an aggregate result. Refuse the 0/1-arg
    // variant with a clear error instead.
    if ((upper === "GREATEST" || upper === "LEAST") && node.args.length < 2) {
      throw new UnsupportedDialectFeatureError(
        "sqlite",
        `${upper} requires 2+ args on SQLite (single-arg MAX/MIN is the aggregate form, not scalar)`,
      )
    }
    if (upper === "GREATEST") {
      return super.printFunctionCall({ ...node, name: "MAX" })
    }
    if (upper === "LEAST") {
      return super.printFunctionCall({ ...node, name: "MIN" })
    }
    return super.printFunctionCall(node)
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
      throw new UnsupportedDialectFeatureError(
        "sqlite",
        `${node.op} (SQLite's LIKE is case-insensitive by default for ASCII — use plain LIKE)`,
      )
    }
    return super.printBinaryOp(node)
  }

  protected override printFullTextSearch(node: FullTextSearchNode): string {
    // SQLite FTS5: table MATCH query
    const col = node.columns.length > 0 ? this.printExpression(node.columns[0]) : "'*'"
    let result = `(${col} MATCH ${this.printExpression(node.query)})`
    if (node.alias) {
      result += ` AS ${quoteIdentifier(node.alias, this.dialect)}`
    }
    return result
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
    return node.alias ? `${inner} AS ${quoteIdentifier(node.alias, this.dialect)}` : inner
  }
}
