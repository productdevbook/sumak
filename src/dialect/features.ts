import { UnsupportedDialectFeatureError } from "../errors.ts"
import type { SQLDialect } from "../types.ts"
import type { Dialect, DialectLike } from "./types.ts"
import { ENGINE_NAMES, MINIMUM_VERSIONS, versionAtLeast } from "./version.ts"
import type { DialectVersion, Engine } from "./version.ts"

/**
 * Central dialect-feature matrix.
 *
 * Every entry names one SQL feature (SQL:*, vendor extension, or AST
 * node), the first version of each engine that has it and one sentence
 * that says what to do instead. Printers and DDL builders check support
 * with {@link supportsFeature} or the {@link assertFeature} guard, so
 * "does MariaDB 10.11 support RETURNING on UPDATE?" has exactly one
 * answer, in one file.
 *
 * **Adding a feature.** Append an entry below. `since` is keyed by
 * engine (`pg`, `mysql`, `mariadb`, `sqlite`, `mssql`); an engine that
 * is absent has no support. `dialects` lists the dialect names that
 * have it at some version, and `hint` ends the error message.
 *
 * **Renaming user-facing strings.** The human-readable feature name
 * travels into `UnsupportedDialectFeatureError.message`. Changing it is
 * a user-visible break.
 *
 * Naming convention: SCREAMING_SNAKE_CASE identifier, short user-facing
 * label. Group by area (see section comments).
 */
export type FeatureDef = {
  readonly label: string
  readonly dialects: readonly SQLDialect[]
  /** The first version of each engine that has the feature; an engine that is absent has none. */
  readonly since: Partial<Record<Engine, string>>
  /** One sentence that says what to do instead. */
  readonly hint: string
}

export const FEATURES = {
  // ── DML behavior ──────────────────────────────────────────────────
  RETURNING: {
    label: "RETURNING",
    dialects: ["pg", "sqlite"],
    since: { pg: "15", mariadb: "10.5", sqlite: "3.35" },
    hint: "Read the row back with a SELECT in the same transaction, or use `insertId` on MySQL.",
  },
  RETURNING_UPDATE: {
    label: "RETURNING on UPDATE",
    dialects: ["pg", "sqlite"],
    since: { pg: "15", mariadb: "13.0", sqlite: "3.35" },
    hint: "Read the rows back with a SELECT in the same transaction.",
  },
  RETURNING_DELETE: {
    label: "RETURNING on DELETE",
    dialects: ["pg", "sqlite"],
    since: { pg: "15", mariadb: "10.11", sqlite: "3.35" },
    hint: "Select the rows first, then delete them, in one transaction.",
  },
  UPDATE_ORDER_LIMIT: {
    label: "UPDATE with ORDER BY / LIMIT",
    dialects: ["pg", "mysql", "sqlite", "mssql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", sqlite: "3.45", mssql: "2019" },
    hint: "Filter with `WHERE id IN (SELECT id … ORDER BY … LIMIT n)`.",
  },
  DISTINCT_ON: {
    label: "DISTINCT ON",
    dialects: ["pg", "mysql", "sqlite", "mssql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", sqlite: "3.45", mssql: "2019" },
    hint: "Use ROW_NUMBER() OVER (PARTITION BY …) in a subquery and keep row 1.",
  },
  INTERSECT_ALL: {
    label: "INTERSECT ALL",
    dialects: ["pg", "mysql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.5" },
    hint: "Use INTERSECT, which removes duplicates.",
  },
  EXCEPT_ALL: {
    label: "EXCEPT ALL",
    dialects: ["pg", "mysql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.5" },
    hint: "Use EXCEPT, which removes duplicates.",
  },
  BETWEEN_SYMMETRIC: {
    label: "BETWEEN SYMMETRIC",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Write the two comparisons with the smaller bound first.",
  },
  IS_DISTINCT_FROM: {
    label: "IS DISTINCT FROM",
    dialects: ["pg", "sqlite"],
    since: { pg: "15", sqlite: "3.39" },
    hint: "Write `(a = b OR (a IS NULL AND b IS NULL))` for IS NOT DISTINCT FROM.",
  },
  ILIKE: {
    label: "ILIKE",
    dialects: ["pg", "mysql", "mssql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", mssql: "2019" },
    hint: "Use like(), which already ignores ASCII case.",
  },
  /** Native on PG, MariaDB and MSSQL (`TOP (n) WITH TIES`); MySQL and SQLite rank a derived table. */
  FETCH_WITH_TIES: {
    label: "FETCH FIRST … WITH TIES",
    dialects: ["pg", "mysql", "sqlite", "mssql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", sqlite: "3.45", mssql: "2019" },
    hint: "Keep the rows whose RANK() is within the limit.",
  },
  LATERAL_JOIN: {
    label: "LATERAL JOIN",
    dialects: ["pg", "mysql", "mssql"],
    since: { pg: "15", mysql: "8.4", mssql: "2019" },
    hint: "Use a correlated subquery or a window function.",
  },
  /** `TABLESAMPLE`. SQL Server has `SYSTEM` only, with `(n PERCENT)`; a sample there is of pages. */
  TABLESAMPLE: {
    label: "TABLESAMPLE",
    dialects: ["pg", "mssql"],
    since: { pg: "15", mssql: "2019" },
    hint: "Order by a random value and limit, or filter on a hash of the key.",
  },
  /** `AS [NOT] MATERIALIZED` on a CTE. */
  CTE_MATERIALIZED: {
    label: "MATERIALIZED on a CTE",
    dialects: ["pg", "sqlite"],
    since: { pg: "15", sqlite: "3.35" },
    hint: "Remove the materialized option.",
  },
  /** `SEARCH … SET` and `CYCLE … SET … USING` on a recursive CTE. */
  RECURSIVE_SEARCH_CYCLE: {
    label: "SEARCH / CYCLE on a recursive CTE",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Carry the path of the row in a column of the recursive query.",
  },
  /** `generate_series(start, stop, step)` in FROM; SQL Server 2022 has `GENERATE_SERIES`. */
  GENERATE_SERIES_FN: {
    label: "generateSeries()",
    dialects: ["pg", "mssql"],
    since: { pg: "15", mssql: "2022" },
    hint: "Count the rows with withRecursive().",
  },
  /** The elements of a JSON array as rows: `jsonb_array_elements`, `JSON_TABLE`, `json_each`, `OPENJSON`. */
  JSON_ELEMENTS_FN: {
    label: "jsonElements()",
    dialects: ["pg", "mysql", "sqlite", "mssql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", sqlite: "3.45", mssql: "2019" },
    hint: "Read the array in the application.",
  },
  /** The members of a JSON object as rows: `jsonb_each`, `json_each`, `OPENJSON`. */
  JSON_ENTRIES_FN: {
    label: "jsonEntries()",
    dialects: ["pg", "sqlite", "mssql"],
    since: { pg: "15", sqlite: "3.45", mssql: "2019" },
    hint: "Read the object in the application, or store a list of key and value and use jsonElements().",
  },
  /** The parts of a string as rows: `string_to_table`, `STRING_SPLIT`. */
  STRING_SPLIT_FN: {
    label: "stringSplit()",
    dialects: ["pg", "mssql"],
    since: { pg: "15", mssql: "2019" },
    hint: "Split the text in the application and pass the parts to jsonElements().",
  },
  FULL_OUTER_JOIN: {
    label: "FULL OUTER JOIN",
    dialects: ["pg", "mssql", "sqlite"],
    since: { pg: "15", sqlite: "3.39", mssql: "2019" },
    hint: "Use a UNION of a LEFT JOIN and a RIGHT JOIN.",
  },

  // ── Upsert / conflict ─────────────────────────────────────────────
  ON_CONFLICT: {
    label: "ON CONFLICT",
    dialects: ["pg", "sqlite", "mssql"],
    since: { pg: "15", sqlite: "3.24", mssql: "2019" },
    hint: "Use ON DUPLICATE KEY UPDATE on MySQL and MariaDB.",
  },
  ON_CONFLICT_CONSTRAINT: {
    label: "ON CONFLICT ON CONSTRAINT",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Name the conflict columns instead of the constraint.",
  },
  ON_DUPLICATE_KEY_UPDATE: {
    label: "ON DUPLICATE KEY UPDATE",
    dialects: ["mysql"],
    since: { mysql: "8.4", mariadb: "10.11" },
    hint: "Use ON CONFLICT on PostgreSQL, SQLite and SQL Server.",
  },
  INSERT_OR_IGNORE: {
    label: "INSERT OR IGNORE / OR REPLACE",
    dialects: ["sqlite"],
    since: { sqlite: "3.45" },
    hint: "Use `onConflict(...)`, then `.doNothing()` for IGNORE or `.doUpdate()` for REPLACE.",
  },
  /**
   * `OVERRIDING { SYSTEM | USER } VALUE` on INSERT — SQL:2003 clause
   * that controls user-supplied values for identity columns. PG (10+)
   * supports both forms natively. MSSQL has the separate `SET
   * IDENTITY_INSERT` *statement* with similar effect for SYSTEM (no
   * USER equivalent); MySQL and SQLite have no analogue at all (their
   * auto-increment columns accept user values directly). Non-PG
   * dialects throw when this clause is set.
   */
  INSERT_OVERRIDING: {
    label: "OVERRIDING SYSTEM/USER VALUE",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Insert the identity value only where the database allows it.",
  },
  MERGE_STATEMENT: {
    label: "MERGE",
    dialects: ["pg", "mssql"],
    since: { pg: "15", mssql: "2019" },
    hint: "Use ON CONFLICT or ON DUPLICATE KEY UPDATE, or separate statements in one transaction.",
  },
  /**
   * `RETURNING` projection on MERGE — PG 17+ accepts the standard
   * form (including the PG-only `merge_action()` projection). MSSQL
   * has the equivalent `OUTPUT` clause; the MSSQL printer rewrites
   * the `MergeNode.returning` slot as `OUTPUT $action, INSERTED.col,
   * DELETED.col` at emit time (the `$action` token is exposed via the
   * dedicated `mergeActionMssql()` helper — `mergeAction()` itself
   * emits PG-specific `MERGE_ACTION()`). MySQL/SQLite have no MERGE.
   */
  MERGE_RETURNING: {
    label: "RETURNING / OUTPUT on MERGE",
    dialects: ["pg", "mssql"],
    since: { pg: "17", mssql: "2019" },
    hint: "Read the rows back with a SELECT after the MERGE, or use PostgreSQL 17 or SQL Server.",
  },

  // ── Row locking ───────────────────────────────────────────────────
  FOR_UPDATE: {
    label: "FOR UPDATE/SHARE",
    dialects: ["pg", "mysql", "mssql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", mssql: "2019" },
    hint: "Lock by writing inside a transaction.",
  },
  FOR_NO_KEY_UPDATE: {
    label: "FOR NO KEY UPDATE / FOR KEY SHARE",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Use FOR UPDATE or FOR SHARE.",
  },
  FOR_UPDATE_OF: {
    label: "FOR UPDATE OF",
    dialects: ["pg", "mssql"],
    since: { pg: "15", mssql: "2019" },
    hint: "Use plain FOR UPDATE.",
  },
  SKIP_LOCKED: {
    label: "SKIP LOCKED",
    dialects: ["pg", "mysql", "mssql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.6", mssql: "2019" },
    hint: "Remove the modifier; no portable form exists.",
  },
  NOWAIT: {
    label: "NOWAIT",
    dialects: ["pg", "mysql", "mssql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", mssql: "2019" },
    hint: "Remove the modifier; no portable form exists.",
  },

  // ── Window functions ──────────────────────────────────────────────
  WINDOW_FUNCTIONS: {
    label: "window functions",
    dialects: ["pg", "mysql", "sqlite", "mssql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", sqlite: "3.25", mssql: "2019" },
    hint: "Compute the value in a subquery, or in the application.",
  },
  WINDOW_NULL_TREATMENT: {
    label: "IGNORE NULLS",
    dialects: ["pg", "mssql"],
    since: { pg: "19", mssql: "2022" },
    hint: "Filter the NULLs in a subquery, or order so they sort last.",
  },
  WINDOW_FRAME_ROWS: {
    label: "ROWS frame",
    dialects: ["pg", "mysql", "sqlite", "mssql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", sqlite: "3.25", mssql: "2019" },
    hint: "Remove the frame clause.",
  },
  WINDOW_FRAME_RANGE: {
    label: "RANGE frame",
    dialects: ["pg", "mysql", "sqlite", "mssql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", sqlite: "3.25", mssql: "2019" },
    hint: "Remove the frame clause.",
  },
  WINDOW_FRAME_GROUPS: {
    label: "GROUPS frame",
    dialects: ["pg", "sqlite"],
    since: { pg: "15", sqlite: "3.28" },
    hint: "Use ROWS or RANGE.",
  },
  /**
   * `EXCLUDE { CURRENT ROW | GROUP | TIES | NO OTHERS }` frame-exclude
   * clause (SQL:2011). PG and SQLite accept all four options; MySQL 8
   * and MSSQL have no equivalent grammar.
   */
  FRAME_EXCLUDE: {
    label: "EXCLUDE frame clause",
    dialects: ["pg", "sqlite"],
    since: { pg: "15", sqlite: "3.28" },
    hint: "Remove the EXCLUDE clause.",
  },

  // ── Aggregates ────────────────────────────────────────────────────
  FILTER_WHERE: {
    label: "aggregate FILTER (WHERE …)",
    dialects: ["pg", "mysql", "sqlite", "mssql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", sqlite: "3.30", mssql: "2019" },
    hint: "Use `SUM(CASE WHEN … THEN x END)`.",
  },
  /**
   * `STRING_AGG(expr, sep [ORDER BY …])`. PG and SQLite (3.44+) have it
   * natively; MySQL prints `GROUP_CONCAT(expr [ORDER BY …] SEPARATOR 'sep')`
   * (the separator must be a literal; its `group_concat_max_len` still
   * truncates long results); MSSQL prints `STRING_AGG(expr, sep) WITHIN GROUP
   * (ORDER BY …)` and has no `DISTINCT`.
   */
  STRING_AGG: {
    label: "STRING_AGG",
    dialects: ["pg", "mysql", "sqlite", "mssql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", sqlite: "3.44", mssql: "2017" },
    hint: "Use GROUP_CONCAT on MySQL and SQLite.",
  },
  GROUP_CONCAT: {
    label: "GROUP_CONCAT",
    dialects: ["mysql", "sqlite"],
    since: { mysql: "8.4", mariadb: "10.11", sqlite: "3.45" },
    hint: "Use STRING_AGG.",
  },
  ARRAY_AGG: {
    label: "ARRAY_AGG",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Use JSON_ARRAYAGG or STRING_AGG.",
  },
  /**
   * `JSON_AGG(expr)` — rows into a JSON array. PG has `JSON_AGG`; MySQL
   * prints `JSON_ARRAYAGG`, SQLite `json_group_array`. MSSQL has no aggregate
   * that builds a JSON array.
   */
  JSON_AGG_FN: {
    label: "JSON_AGG",
    dialects: ["pg", "mysql", "sqlite"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", sqlite: "3.45" },
    hint: "Aggregate the rows in the application.",
  },
  /**
   * `ANY_VALUE(expr)` — PG 16+ and MySQL 8. SQLite and MSSQL have no such
   * function. MySQL's is not an aggregate itself: without a `GROUP BY` it
   * returns one value per row.
   */
  ANY_VALUE_FN: {
    label: "ANY_VALUE",
    dialects: ["pg", "mysql"],
    since: { pg: "16", mysql: "8.4" },
    hint: "Use MIN() or MAX() on the column, or add it to GROUP BY.",
  },
  /**
   * SQL standard ordered-set aggregates — `PERCENTILE_CONT`,
   * `PERCENTILE_DISC`, `MODE` etc. with the `WITHIN GROUP (ORDER BY
   * …)` clause. PG only: MySQL has none, and MSSQL's `PERCENTILE_*` are
   * window functions that need `OVER` and do not collapse rows.
   */
  ORDERED_SET_AGGREGATES: {
    label: "ordered-set aggregates (WITHIN GROUP)",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Compute the value with a window function.",
  },
  /**
   * Univariate statistical aggregates under the **standard names**
   * `STDDEV`, `STDDEV_POP`, `STDDEV_SAMP`. PG and MySQL have them; MSSQL
   * prints `STDEV` / `STDEVP`. SQLite has no statistical aggregates.
   * `STDDEV` is the sample deviation everywhere: MySQL's own `STDDEV` is
   * the population one, so it prints `STDDEV_SAMP` there.
   */
  STDDEV_FN: {
    label: "STDDEV / STDDEV_POP / STDDEV_SAMP",
    dialects: ["pg", "mysql", "mssql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", mssql: "2019" },
    hint: "Compute it from SUM and COUNT in the query.",
  },
  /**
   * See {@link STDDEV_FN}. MSSQL prints `VAR` / `VARP`; MySQL's own
   * `VARIANCE` is the population variance, so it prints `VAR_SAMP` there.
   */
  VARIANCE_FN: {
    label: "VARIANCE / VAR_POP / VAR_SAMP",
    dialects: ["pg", "mysql", "mssql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", mssql: "2019" },
    hint: "Compute it from SUM and COUNT in the query.",
  },
  /**
   * Bivariate linear-regression aggregates — `CORR`, `COVAR_POP`,
   * `COVAR_SAMP`, `REGR_SLOPE`, `REGR_INTERCEPT`, `REGR_R2`. PG
   * implements the full set under the standard names. **MSSQL has
   * none of these as built-ins** — hand-rolling via `SUM` / `AVG`
   * with the variance/covariance identities is the only path on
   * T-SQL. MySQL and SQLite likewise lack them. The printer refuses
   * on every non-PG dialect rather than emit SQL the engine rejects.
   */
  LINEAR_REGRESSION_AGG: {
    label: "linear-regression aggregates (CORR / COVAR_* / REGR_*)",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Compute it with SUM and COUNT in the query.",
  },
  /**
   * Bitwise aggregates `BIT_AND(int)` / `BIT_OR(int)` — reduce a column
   * of integers via the matching bitwise operator. PG and MySQL ship
   * both natively (MySQL returns an unsigned 64-bit result). SQLite and
   * MSSQL have no built-in equivalent.
   */
  BIT_AGGREGATES: {
    label: "BIT_AND / BIT_OR aggregates",
    dialects: ["pg", "mysql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11" },
    hint: "Aggregate the rows in the application.",
  },
  /**
   * `BIT_XOR(int)` aggregate — bitwise XOR fold. PG 14+ and MySQL ship
   * it natively. SQLite and MSSQL have no equivalent.
   */
  BIT_XOR_AGG: {
    label: "BIT_XOR aggregate",
    dialects: ["pg", "mysql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11" },
    hint: "Aggregate the rows in the application.",
  },
  /**
   * Boolean aggregates `BOOL_AND(bool)` / `BOOL_OR(bool)` — reduce a
   * column of booleans to a single boolean. PG ships both under the
   * standard names (with `EVERY` as a synonym for `BOOL_AND`). **MySQL,
   * SQLite and MSSQL have no equivalent built-in** — the portable
   * workaround is `MIN(CAST(b AS int))` / `MAX(CAST(b AS int))`.
   */
  BOOL_AGGREGATES: {
    label: "BOOL_AND / BOOL_OR aggregates",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Use `MIN(CASE WHEN x THEN 1 ELSE 0 END) = 1`.",
  },
  /**
   * `NTH_VALUE(expr, n)` window function — the Nth value in the window
   * frame (1-indexed). Supported on PG, MySQL 8, SQLite 3.25+. **MSSQL
   * has no equivalent** — its `OFFSET FETCH` clause is row-based, not
   * window-frame-based. Refuses on MSSQL. `FIRST_VALUE` / `LAST_VALUE`
   * are portable across all four dialects and don't need a flag.
   */
  NTH_VALUE_FN: {
    label: "NTH_VALUE window function",
    dialects: ["pg", "mysql", "sqlite"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", sqlite: "3.45" },
    hint: "Number the rows with ROW_NUMBER() OVER (…) in a subquery and keep row n.",
  },

  // ── Arrays / JSON ─────────────────────────────────────────────────
  ARRAY_LITERALS: {
    label: "ARRAY[...]",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Use a JSON array or a child table.",
  },
  ARRAY_CONTAINS_OPS: {
    label: "array operators (@>, <@, &&)",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Use a JSON column or a child table.",
  },
  /**
   * PG array function-call helpers — `array_append`, `array_prepend`,
   * `array_cat`, `array_length`, `array_positions`, `array_position`,
   * `array_remove`, `array_replace`, `array_to_string`, and `unnest`.
   * All ten share the same PG-only support: MySQL / SQLite / MSSQL have
   * no first-class array type, so none of these functions exist on them
   * under the same names with the same semantics. A user-defined
   * function with one of these names would have a colliding signature
   * and silently mis-evaluate; the printer refuses on every non-PG
   * dialect so the failure points at the builder call.
   */
  PG_ARRAY_FNS: {
    label: "PostgreSQL array functions (array_append / array_cat / unnest / …)",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Use a JSON column or a child table.",
  },
  /**
   * `col <op> ANY/ALL (subquery)`. PG supports all six comparison
   * ops; MySQL 8 and SQL Server support the subquery-operand form;
   * SQLite rejects both.
   */
  QUANTIFIED_SUBQUERY: {
    label: "ANY/ALL subquery",
    dialects: ["pg", "mysql", "mssql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", mssql: "2019" },
    hint: "Use IN or EXISTS.",
  },
  /**
   * `col <op> ANY/ALL (ARRAY[...])` — array-operand form. PG only;
   * MySQL and SQL Server accept the subquery form but not this one.
   */
  QUANTIFIED_ARRAY: {
    label: "ANY/ALL array operand",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Use `IN (…)`.",
  },

  /** `GROUP BY GROUPING SETS ((a, b), (a), ())`. PG + MSSQL only; MySQL and SQLite have no such construct. */
  GROUPING_SETS: {
    label: "GROUPING SETS",
    dialects: ["pg", "mssql"],
    since: { pg: "15", mssql: "2019" },
    hint: "Use a UNION ALL of the GROUP BY queries.",
  },
  /** `GROUP BY CUBE(a, b)`. PG + MSSQL only; SQLite has no CUBE and MySQL has no CUBE form. */
  GROUPING_CUBE: {
    label: "CUBE",
    dialects: ["pg", "mssql"],
    since: { pg: "15", mssql: "2019" },
    hint: "Use a UNION ALL of the GROUP BY queries.",
  },
  /**
   * `GROUP BY ROLLUP(a, b)`. PG + MSSQL. MySQL prints `GROUP BY a, b WITH
   * ROLLUP` when ROLLUP is the only GROUP BY item. SQLite has no ROLLUP.
   */
  GROUPING_ROLLUP: {
    label: "ROLLUP",
    dialects: ["pg", "mssql", "mysql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", mssql: "2019" },
    hint: "Use a UNION ALL of the GROUP BY queries.",
  },
  /** `GROUPING(col)` — tells a subtotal row from a data row. SQLite has none. */
  GROUPING_FN: {
    label: "GROUPING",
    dialects: ["pg", "mysql", "mssql"],
    since: { pg: "15", mysql: "8.4", mssql: "2019" },
    hint: "Test the column for NULL.",
  },
  JSON_ARROW: {
    label: "-> / ->> JSON operators",
    dialects: ["pg", "mysql", "sqlite", "mssql"],
    since: { pg: "15", mysql: "8.4", mariadb: "13.1", sqlite: "3.38", mssql: "2019" },
    hint: "Use `jsonValue()` or the JSON function of the dialect.",
  },
  JSON_PATH_ARROW: {
    label: "#> / #>> JSON path operators",
    dialects: ["pg", "mssql"],
    since: { pg: "15", mssql: "2019" },
    hint: "Chain `->` one key at a time.",
  },
  /** `@>` on PostgreSQL, `JSON_CONTAINS` on MySQL and MariaDB: each engine's own containment. */
  JSON_CONTAINS_FN: {
    label: "jsonContains()",
    dialects: ["pg", "mysql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11" },
    hint: "Read the value with `.text()` and compare it.",
  },
  JSONB_OPERATORS: {
    label: "jsonb operators",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Read the value with `.text()`, or use the database's own JSON functions through `sql`.",
  },
  VECTOR_DISTANCE: {
    label: "pgvector distance operators",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Use the database's own vector functions through `sql`.",
  },
  RANGE_OPERATORS: {
    label: "range operators",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Keep the two ends in columns of their own and compare them.",
  },
  SPATIAL_FUNCTIONS: {
    label: "PostGIS spatial functions",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Use the database's own spatial functions through `sql`.",
  },
  TRIGRAM_SEARCH: {
    label: "pg_trgm trigram search",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Use `like()` or the full-text search of the database.",
  },
  JSONB: { label: "JSONB", dialects: ["pg"], since: { pg: "15" }, hint: "Use a `json` column." },
  /**
   * `expr IS [NOT] JSON` — SQL:2016 predicate. PG 16+ has it natively; MySQL
   * prints `JSON_VALID(expr)`, SQLite `json_valid(expr)`, MSSQL
   * `ISJSON(expr, VALUE) = 1`.
   */
  IS_JSON_PREDICATE: {
    label: "IS JSON predicate",
    dialects: ["pg", "mysql", "sqlite", "mssql"],
    since: { pg: "16", mysql: "8.4", mariadb: "10.11", sqlite: "3.45", mssql: "2019" },
    hint: "Check with the dialect JSON validity function in `sql`.",
  },
  /**
   * The `SCALAR` / `ARRAY` / `OBJECT` kind of `IS JSON`. PG 16+ and MSSQL 2022
   * (`ISJSON(expr, OBJECT)`); `JSON_VALID` / `json_valid` take no kind.
   */
  IS_JSON_KIND: {
    label: "IS JSON SCALAR / ARRAY / OBJECT",
    dialects: ["pg", "mssql"],
    since: { pg: "16", mssql: "2022" },
    hint: "Use IS JSON without the SCALAR, ARRAY or OBJECT kind.",
  },
  /**
   * `JSON_VALUE(json_expr, '$.path' [RETURNING type])` — SQL:2016
   * scalar JSON extraction. PG 17+, MySQL 8, MSSQL accept the bare
   * form; PG 17+ and MySQL 8 also accept the `RETURNING type` clause
   * (MSSQL always returns nvarchar(4000), and the printer refuses a
   * non-empty `returningType`). SQLite has no direct equivalent
   * (`json_extract` differs on both path grammar and the
   * missing-vs-null semantics) and the printer refuses.
   */
  JSON_VALUE_FN: {
    label: "JSON_VALUE function",
    dialects: ["pg", "mysql", "mssql"],
    since: { pg: "17", mysql: "8.4", mariadb: "10.11", mssql: "2016" },
    hint: "Use `->>`.",
  },
  /**
   * `JSON_QUERY(json_expr, '$.path' [RETURNING type])` — SQL:2016
   * JSON-typed extraction (returns JSON / JSONB rather than a coerced
   * scalar). PG 17+ accepts both the bare and `RETURNING` forms;
   * MSSQL accepts only the bare form (its `JSON_QUERY` always returns
   * nvarchar). MySQL 8 has no `JSON_QUERY` — `JSON_EXTRACT` is the
   * closest fit. SQLite has no equivalent at all.
   */
  JSON_QUERY_FN: {
    label: "JSON_QUERY function",
    dialects: ["pg", "mssql"],
    since: { pg: "17", mariadb: "10.11", mssql: "2016" },
    hint: "Use `->`.",
  },
  /**
   * `JSON_EXISTS(json_expr, '$.path')` — SQL:2016 boolean predicate
   * that returns TRUE when the path resolves to a value in the JSON
   * document. PG 17+ has it natively; MySQL prints
   * `JSON_CONTAINS_PATH(doc, 'one', path)`, MSSQL 2022
   * `JSON_PATH_EXISTS(doc, path) = 1`, SQLite `json_type(doc, path) IS NOT NULL`.
   */
  JSON_EXISTS_FN: {
    label: "JSON_EXISTS function",
    dialects: ["pg", "mysql", "sqlite", "mssql"],
    since: { pg: "17", mysql: "8.4", mariadb: "10.11", sqlite: "3.45", mssql: "2022" },
    hint: "Use the JSON path operators or `jsonValue()`.",
  },
  /**
   * `JSON_BUILD_OBJECT(k, v, …)` — PG. MySQL prints `JSON_OBJECT(k, v, …)`,
   * SQLite `json_object(k, v, …)`, MSSQL 2022 `JSON_OBJECT(k: v, …)`.
   */
  JSON_BUILD_OBJECT_FN: {
    label: "JSON_BUILD_OBJECT",
    dialects: ["pg", "mysql", "sqlite", "mssql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", sqlite: "3.45", mssql: "2022" },
    hint: "Build the object in the application.",
  },
  /**
   * `TO_JSON(expr)` — PG. SQLite prints `json_quote(expr)`. MySQL's
   * `JSON_QUOTE` takes only strings and MSSQL has nothing equivalent.
   */
  TO_JSON_FN: {
    label: "TO_JSON",
    dialects: ["pg", "sqlite"],
    since: { pg: "15", sqlite: "3.45" },
    hint: "Use JSON_OBJECT or a cast.",
  },

  // ── Full-text search ──────────────────────────────────────────────
  FTS_TSVECTOR: {
    label: "to_tsvector / to_tsquery",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Use MATCH AGAINST, FTS5 or CONTAINS on the other databases.",
  },
  FTS_WEB_QUERY: {
    label: "websearch_to_tsquery",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Use another text search mode.",
  },
  FTS_RANK: {
    label: "textRank()",
    dialects: ["pg", "sqlite"],
    since: { pg: "15", sqlite: "3.45" },
    hint: "Order by a rank the database gives you through `sql`.",
  },
  FTS_HIGHLIGHT: {
    label: "highlight()",
    dialects: ["pg", "sqlite"],
    since: { pg: "15", sqlite: "3.45" },
    hint: "Mark the matches in the application.",
  },
  FTS_MATCH: {
    label: "MATCH AGAINST",
    dialects: ["mysql"],
    since: { mysql: "8.4", mariadb: "10.11" },
    hint: "Use the full-text search of the database you run.",
  },
  FTS_SQLITE_MATCH: {
    label: "FTS5 MATCH",
    dialects: ["sqlite"],
    since: { sqlite: "3.45" },
    hint: "Use the full-text search of the database you run.",
  },
  FTS_MSSQL_CONTAINS: {
    label: "CONTAINS",
    dialects: ["mssql"],
    since: { mssql: "2019" },
    hint: "Use the full-text search of the database you run.",
  },

  // ── Regex functions ───────────────────────────────────────────────
  /**
   * `REGEXP_REPLACE(haystack, pattern, replacement[, flags])` —
   * search-and-replace by regex. PG (since 7.4) and MySQL 8 ship it
   * under the standard name. SQLite has a `regexp_replace` only when
   * built with the `regexp` extension (e.g. `SQLITE_ENABLE_REGEXP`);
   * we still list SQLite as supported here because the parser
   * accepts the call — the failure surfaces at execution if the
   * extension is absent, which matches sumak's policy of trusting
   * the engine for extension presence. MSSQL has no equivalent
   * built-in (`STRING_AGG` does not regex-replace and `LIKE` is a
   * glob, not a regex); the printer refuses.
   */
  REGEXP_REPLACE_FN: {
    label: "REGEXP_REPLACE",
    dialects: ["pg", "mysql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11" },
    hint: "Replace in the application.",
  },
  /**
   * `REGEXP_LIKE(haystack, pattern[, flags])` — boolean regex test.
   * PG 15+ ships the standard function name (`regexp_like(text,
   * pattern[, flags])`); older PG users have only the `~` / `~*`
   * operators. MySQL 8 implements `REGEXP_LIKE(expr, pat[,
   * match_type])`. SQLite exposes the same semantics through the
   * `REGEXP` operator (only when the regexp extension is loaded) but
   * has no `regexp_like` function — the printer refuses so callers
   * pick the operator form explicitly. MSSQL has neither.
   */
  REGEXP_LIKE_FN: {
    label: "REGEXP_LIKE",
    dialects: ["pg", "mysql"],
    since: { pg: "15", mysql: "8.4" },
    hint: "Use the REGEXP operator, or filter in the application.",
  },
  /**
   * PG `regexp_matches(haystack, pattern[, flags])` — returns a
   * `text[]` of captured groups (and is set-returning under the `g`
   * flag). **PG-only**: MySQL has `REGEXP_SUBSTR` which returns just
   * the matched substring (no group breakdown); SQLite and MSSQL
   * have no equivalent at all.
   */
  REGEXP_MATCHES_FN: {
    label: "REGEXP_MATCHES",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Use REGEXP_SUBSTR.",
  },
  /**
   * `REGEXP_SUBSTR(haystack, pattern[, position[, occurrence[,
   * flags]]])` — extract the first (or Nth) regex match. PG 15+ and
   * MySQL 8 both ship the function with the same shape (PG calls it
   * `regexp_substr`; both engines accept the standard name and
   * argument order). SQLite has no `REGEXP_SUBSTR`; MSSQL likewise
   * has no native equivalent.
   */
  REGEXP_SUBSTR_FN: {
    label: "REGEXP_SUBSTR",
    dialects: ["pg", "mysql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11" },
    hint: "Match in the application.",
  },

  // ── String functions ──────────────────────────────────────────────
  /**
   * SQL standard `OVERLAY(<target> PLACING <repl> FROM <from> [FOR
   * <count>])` — substring replace by position. PG only. MySQL's `INSERT()`
   * and MSSQL's `STUFF()` differ when `from` lies outside the string, so
   * they are not printed as equivalents.
   */
  OVERLAY_FN: {
    label: "OVERLAY",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Use SUBSTRING and concatenation.",
  },
  /** `REVERSE(str)`. SQLite has no such function. */
  REVERSE_FN: {
    label: "REVERSE",
    dialects: ["pg", "mysql", "mssql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", mssql: "2019" },
    hint: "Reverse the string in the application.",
  },
  /**
   * `LTRIM(str, chars)` / `RTRIM(str, chars)` with a character-set argument.
   * MySQL's `LTRIM` takes one argument; its `TRIM(LEADING chars FROM …)`
   * strips a substring, not a character set.
   */
  TRIM_CHARS_ARG: {
    label: "LTRIM / RTRIM with a character set",
    dialects: ["pg", "sqlite", "mssql"],
    since: { pg: "15", sqlite: "3.45", mssql: "2022" },
    hint: "Use TRIM(… FROM …), or REPLACE.",
  },
  /** `CURRENT_USER` / `SESSION_USER`. SQLite has none. */
  USER_FNS: {
    label: "CURRENT_USER / SESSION_USER",
    dialects: ["pg", "mysql", "mssql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", mssql: "2019" },
    hint: "Read the user in the application.",
  },
  /** `SYSTEM_USER`: PostgreSQL has it from 16. SQLite has none. */
  SYSTEM_USER_FN: {
    label: "SYSTEM_USER",
    dialects: ["pg", "mysql", "mssql"],
    since: { pg: "16", mysql: "8.4", mariadb: "10.11", mssql: "2019" },
    hint: "Use CURRENT_USER, or read the user in the application.",
  },
  /** `LOCALTIME` / `LOCALTIMESTAMP`. SQLite has neither. */
  LOCAL_TIME_FNS: {
    label: "LOCALTIME / LOCALTIMESTAMP",
    dialects: ["pg", "mysql", "mssql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", mssql: "2019" },
    hint: "Pass the time as a parameter.",
  },

  // ── Date/time functions ───────────────────────────────────────────
  /**
   * SQL standard `EXTRACT(<field> FROM <expr>)`. All four dialects
   * accept the standard form for the common fields (YEAR, MONTH, DAY,
   * HOUR, MINUTE, SECOND), but the *recognized* field set differs:
   * PG has the richest list (DOW, DOY, EPOCH, ISOYEAR, ISODOW, etc.).
   * MySQL, SQLite (strftime) and MSSQL (DATEPART) print the fields they
   * have an exact equivalent for (the printers keep the table) and
   * refuse the rest with the field named in the error.
   */
  EXTRACT_FN: {
    label: "EXTRACT",
    dialects: ["pg", "mysql", "sqlite", "mssql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", sqlite: "3.45", mssql: "2019" },
    hint: "Use the date function of the database through `sql`.",
  },
  /**
   * PG `DATE_TRUNC(unit, ts)` — round a timestamp down to the named
   * unit ('year', 'month', 'day', …). MSSQL 2022 prints `DATETRUNC(unit, ts)`
   * for the units both have (year, quarter, month, week, day, hour, minute,
   * second, millisecond, microsecond). MySQL/SQLite have no equivalent.
   */
  DATE_TRUNC_FN: {
    label: "DATE_TRUNC",
    dialects: ["pg", "mssql"],
    since: { pg: "15", mssql: "2022" },
    hint: "Use DATE_FORMAT, strftime or DATEADD/DATEDIFF.",
  },
  /**
   * PG `AGE(end, start)` / `AGE(now, start)` — returns an interval
   * difference between two timestamps. PG only — no portable
   * equivalent on the other dialects (MySQL's `TIMESTAMPDIFF` returns
   * a numeric in chosen units; MSSQL's `DATEDIFF` similarly).
   */
  AGE_FN: {
    label: "AGE",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Subtract the two timestamps.",
  },

  // ── Math ──────────────────────────────────────────────────────────
  /** `GREATEST(a, b, …)` and `LEAST(a, b, …)`. SQLite prints its scalar `MAX` / `MIN`; SQL Server has them from 2022. */
  GREATEST_LEAST_FNS: {
    label: "GREATEST / LEAST",
    dialects: ["pg", "mysql", "sqlite", "mssql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", sqlite: "3.45", mssql: "2022" },
    hint: "Use a CASE expression.",
  },
  /**
   * `PI()` — the niladic constant function. PG / MySQL / MSSQL ship it
   * natively; SQLite has it in the math functions (3.35+, compiled in
   * by better-sqlite3 like `LN` / `SIN`).
   */
  PI_FN: {
    label: "PI()",
    dialects: ["pg", "mysql", "sqlite", "mssql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", sqlite: "3.45", mssql: "2019" },
    hint: "Pass the constant as a parameter.",
  },
  /**
   * Trigonometric and angle-unit-conversion built-ins — `SIN`, `COS`,
   * `TAN`, `DEGREES`, `RADIANS`. PG / MySQL / MSSQL ship them
   * unconditionally; SQLite added them in **3.35** alongside the rest
   * of the math-extension built-ins. Older SQLite builds reject the
   * names at parse — the printer can't gate per-version, so engines
   * older than 3.35 will surface a driver-level "no such function"
   * error. The feature is gated as available on `sqlite` because the
   * supported version line for sumak is 3.35+.
   */
  TRIGONOMETRY_FNS: {
    label: "SIN / COS / TAN / DEGREES / RADIANS",
    dialects: ["pg", "mysql", "sqlite", "mssql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", sqlite: "3.45", mssql: "2019" },
    hint: "Compute the value in the application.",
  },

  // ── Temporal ──────────────────────────────────────────────────────
  TEMPORAL_FOR_SYSTEM_TIME: {
    label: "FOR SYSTEM_TIME (SQL:2011 temporal tables)",
    dialects: ["mssql"],
    since: { mssql: "2016" },
    hint: "Keep a history table.",
  },

  // ── DDL ───────────────────────────────────────────────────────────
  IF_NOT_EXISTS_TABLE: {
    label: "CREATE TABLE IF NOT EXISTS",
    dialects: ["pg", "mysql", "sqlite"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", sqlite: "3.45" },
    hint: "Check the catalog first.",
  },
  IF_EXISTS_DROP: {
    label: "DROP ... IF EXISTS",
    dialects: ["pg", "mysql", "sqlite"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", sqlite: "3.45" },
    hint: "Check the catalog first.",
  },
  RENAME_COLUMN: {
    label: "ALTER TABLE RENAME COLUMN",
    dialects: ["pg", "mysql", "sqlite", "mssql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", sqlite: "3.45", mssql: "2019" },
    hint: "Add the new column, copy the data and drop the old one.",
  },
  /** `CREATE VIEW … AS <select>`. SQL standard — every dialect ships it. */
  CREATE_VIEW: {
    label: "CREATE VIEW",
    dialects: ["pg", "mysql", "sqlite", "mssql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", sqlite: "3.45", mssql: "2019" },
    hint: "Run the query itself.",
  },
  /**
   * `CREATE OR REPLACE VIEW` — PG / MySQL / SQLite emit the standard
   * form. MSSQL's analogue is `CREATE OR ALTER VIEW` (2016-SP1+), which
   * the DDL printer emits when this flag is set on the node and the
   * dialect is `mssql` — the divergence is handled at print time, not
   * via the feature matrix. SQLite has no `OR REPLACE` and no `OR
   * ALTER`; the printer refuses there with a pointer at the DROP+CREATE
   * workaround. The matrix excludes MSSQL because the user-facing
   * keyword differs; callers who need MSSQL emit via the same builder
   * (`createView(...).orReplace()`) and rely on the printer rewrite.
   */
  OR_REPLACE_VIEW: {
    label: "CREATE OR REPLACE VIEW",
    dialects: ["pg", "mysql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11" },
    hint: "Use `.orAlter()` on SQL Server, or drop the view, then create it.",
  },
  MATERIALIZED_VIEW: {
    label: "MATERIALIZED VIEW",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Use a table that you refresh.",
  },
  /**
   * `REFRESH MATERIALIZED VIEW CONCURRENTLY` — PG only. Requires a
   * UNIQUE index on the view; without one PG raises at execution time.
   * MySQL / SQLite / MSSQL have no materialized views at all (gated by
   * {@link MATERIALIZED_VIEW}); this flag adds the concurrent-refresh
   * subfeature on top.
   */
  MATERIALIZED_VIEW_CONCURRENT_REFRESH: {
    label: "REFRESH MATERIALIZED VIEW CONCURRENTLY",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Refresh without CONCURRENTLY.",
  },
  GIN_INDEX: {
    label: "GIN index",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Use a plain index.",
  },
  GIST_INDEX: {
    label: "GIST index",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Use a plain index.",
  },
  PARTIAL_INDEX: {
    label: "partial index (WHERE)",
    dialects: ["pg", "sqlite", "mssql"],
    since: { pg: "15", sqlite: "3.45", mssql: "2019" },
    hint: "Index the whole table.",
  },
  INDEX_INCLUDE: {
    label: "index INCLUDE columns",
    dialects: ["pg", "mssql"],
    since: { pg: "15", mssql: "2019" },
    hint: "Put the column in the key.",
  },
  INDEX_OPCLASS: {
    label: "index operator class",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Remove the operator class.",
  },
  INDEX_NULLS_ORDER: {
    label: "index NULLS FIRST / LAST",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Remove NULLS FIRST / LAST.",
  },
  INDEX_STORAGE_PARAMS: {
    label: "index storage parameters (WITH)",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Remove the storage parameters.",
  },
  INDEX_PREFIX_LENGTH: {
    label: "index prefix length",
    dialects: ["mysql"],
    since: { mysql: "8.4", mariadb: "10.11" },
    hint: "Remove the prefix length.",
  },
  INDEX_EXPRESSIONS: {
    label: "expression index",
    dialects: ["pg", "mysql", "sqlite"],
    since: { pg: "15", mysql: "8.4", sqlite: "3.45" },
    hint: "Add a generated column and index it.",
  },
  INDEX_COLLATE: {
    label: "index column COLLATE",
    dialects: ["pg", "sqlite"],
    since: { pg: "15", sqlite: "3.45" },
    hint: "Set the collation on the column.",
  },
  INDEX_METHOD: {
    label: "index method (USING)",
    dialects: ["pg", "mysql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11" },
    hint: "Remove USING.",
  },
  /**
   * PG `EXCLUDE` table-level constraint — a generalization of UNIQUE
   * where each element specifies its own commutative operator (`room
   * WITH =, during WITH &&` for range-overlap exclusion). Backed by a
   * GiST / SP-GiST / btree index depending on the operators used.
   * MySQL / SQLite / MSSQL have no equivalent grammar; the closest
   * fit is a unique partial index, which is a different shape (only
   * supports equality) and is best expressed via the partial-index
   * API. The printer refuses on every non-PG dialect.
   */
  EXCLUDE_CONSTRAINTS: {
    label: "EXCLUDE constraint",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Use a unique index.",
  },
  /** `DEFERRABLE [INITIALLY DEFERRED]` on a foreign key. */
  DEFERRABLE_FOREIGN_KEYS: {
    label: "DEFERRABLE foreign key",
    dialects: ["pg", "sqlite"],
    since: { pg: "15", sqlite: "3.45" },
    hint: "Insert the referenced row first, or make the column nullable and set it afterwards.",
  },
  DEFERRABLE_UNIQUE: {
    label: "DEFERRABLE unique constraint",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Move the values through one that no row has.",
  },
  /** `ON UPDATE CURRENT_TIMESTAMP` on a column. */
  ON_UPDATE_NOW: {
    label: "ON UPDATE CURRENT_TIMESTAMP",
    dialects: ["mysql"],
    since: { mysql: "8.4", mariadb: "10.11" },
    hint: "Use $onUpdate() on the column, or a trigger.",
  },
  CASCADE_DROP: {
    label: "DROP ... CASCADE",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Drop the dependent objects first.",
  },
  /**
   * `COMMENT ON TABLE` / `COMMENT ON COLUMN` (PG syntax) and the
   * equivalent MySQL forms (`ALTER TABLE … COMMENT = '…'` for table
   * comments; inline `<col_def> COMMENT '…'` for column comments
   * inside `CREATE TABLE`), and on SQL Server the `MS_Description` extended
   * property set through `sp_addextendedproperty` / `sp_updateextendedproperty`.
   * SQLite has no equivalent at all, so the DDL printer refuses a
   * comment node there and the migration diff plans no comment step.
   */
  OBJECT_COMMENTS: {
    label: "COMMENT ON TABLE / COLUMN",
    dialects: ["pg", "mysql", "mssql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", mssql: "2019" },
    hint: "Keep the comment in the schema only.",
  },
  /**
   * `CREATE SEQUENCE` / `DROP SEQUENCE` — first-class sequence objects.
   * PG and MSSQL both ship a standard-compliant grammar (PG's superset
   * is broader: `OWNED BY`, `IF NOT EXISTS`, `CACHE` with explicit `NO
   * CACHE`), and so does MariaDB. MySQL and SQLite have no sequence object at all — they
   * only support inline `AUTO_INCREMENT` / `AUTOINCREMENT` on a column.
   * The DDL printer refuses on the unsupported dialects rather than
   * emit a statement the engine will reject.
   */
  SEQUENCES: {
    label: "CREATE SEQUENCE / DROP SEQUENCE",
    dialects: ["pg", "mssql"],
    since: { pg: "15", mariadb: "10.3", mssql: "2019" },
    hint: "Use an identity column.",
  },
  PAD_FNS: {
    label: "lpad() / rpad()",
    dialects: ["pg", "mysql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11" },
    hint: "Pad the value in the application.",
  },
  REPEAT_FN: {
    label: "repeat()",
    dialects: ["pg", "mysql", "mssql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", mssql: "2019" },
    hint: "Repeat the value in the application.",
  },
  /** SQL Server's `RAND()` is one value for the whole statement, not one per row. */
  RANDOM_FN: {
    label: "random()",
    dialects: ["pg", "mysql", "sqlite"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", sqlite: "3.45" },
    hint: "Order by `sql`NEWID()``, or draw the numbers in the application.",
  },
  /**
   * Runtime sequence helpers — `nextval('seq')`, `currval('seq')`,
   * `setval('seq', n[, is_called])`. PG only; these are the PG-native
   * function-shape access path to a sequence. MSSQL uses a different
   * grammar (`NEXT VALUE FOR <seq>`) which is not a function call —
   * supporting it cleanly needs a dedicated AST node and a separate
   * pass. For the first cut we expose only the PG forms.
   */
  SEQUENCE_FNS: {
    label: "nextval / currval / setval",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Use an identity column.",
  },
  /**
   * `TRUNCATE [TABLE] <name>` — fast row-removal DDL. PG, MySQL, and
   * MSSQL all ship it; SQLite has no TRUNCATE at all (DELETE FROM is
   * the workaround, with different semantics — DELETE fires row
   * triggers and is fully transactional, while TRUNCATE on PG/MySQL is
   * DDL with looser durability and trigger semantics). The printer
   * refuses on SQLite via this flag.
   */
  TRUNCATE_TABLE: {
    label: "TRUNCATE TABLE",
    dialects: ["pg", "mysql", "mssql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", mssql: "2019" },
    hint: "Use DELETE without a WHERE and `.allRows()`.",
  },
  /**
   * PostgreSQL-specific TRUNCATE modifiers — multi-table list, `ONLY`,
   * `RESTART IDENTITY` / `CONTINUE IDENTITY`, `CASCADE` / `RESTRICT`.
   * MySQL and MSSQL accept only the simple `TRUNCATE TABLE <name>`
   * form and refuse every option here at print time (the equivalents
   * live in dialect-specific surfaces — `ALTER TABLE …
   * AUTO_INCREMENT = 1` on MySQL, `DBCC CHECKIDENT (t, RESEED, 0)` on
   * MSSQL).
   */
  TRUNCATE_PG_OPTIONS: {
    label: "TRUNCATE multi-table / ONLY / RESTART IDENTITY / CASCADE",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Truncate each table on its own, without the options.",
  },
  /**
   * `VACUUM` — reclaim row storage left over by dead tuples (and,
   * with `ANALYZE`, refresh planner stats). PG only as a first-class
   * statement under this name: MySQL has the unrelated `OPTIMIZE
   * TABLE`, SQLite has whole-database `VACUUM` with no options, and
   * MSSQL has no equivalent (`DBCC SHRINKDATABASE` / `DBCC SHRINKFILE`
   * cover similar ground but with different semantics). The dialect-
   * aware variants need separate AST nodes; for the first cut we gate
   * the shared `VacuumNode` shape behind this PG-only flag.
   */
  VACUUM_STMT: {
    label: "VACUUM",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Run the maintenance command with the tool of your database.",
  },
  /**
   * `ANALYZE` — refresh planner stats. PG only under this exact shape
   * (option-list form). MySQL has `ANALYZE TABLE` with different
   * grammar; SQLite has `ANALYZE` with no options; MSSQL uses
   * `UPDATE STATISTICS`. The first cut refuses on all three non-PG
   * dialects and leaves dialect-aware variants for follow-ups.
   */
  ANALYZE_STMT: {
    label: "ANALYZE",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Run the maintenance command with the tool of your database.",
  },
  /**
   * `REINDEX` — rebuild indexes. PG only under this exact grammar
   * (`REINDEX { INDEX | TABLE | SCHEMA | DATABASE | SYSTEM } name`).
   * MSSQL has `ALTER INDEX … REBUILD`; MySQL has `OPTIMIZE TABLE` /
   * `ALTER TABLE … FORCE`; SQLite has its own `REINDEX [name]` form
   * with no target keywords. The first cut refuses on non-PG; the
   * SQLite shape in particular needs its own AST node.
   */
  REINDEX_STMT: {
    label: "REINDEX",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Rebuild the index with the tool of your database.",
  },
  /**
   * Row Level Security — `ALTER TABLE … ENABLE / DISABLE / FORCE / NO
   * FORCE ROW LEVEL SECURITY` and `CREATE POLICY` / `DROP POLICY` on
   * top of it. PG only. MySQL / SQLite have no equivalent feature at
   * all. MSSQL's "Row-Level Security" is a different design (security
   * policy objects + predicate functions, attached via `CREATE
   * SECURITY POLICY`); surfacing it cleanly needs a dedicated AST
   * node and a separate pass. The DDL printer refuses on every non-PG
   * dialect for both the RLS toggle and the policy DDL.
   */
  ROW_LEVEL_SECURITY: {
    label: "Row Level Security",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Filter in the query with a plugin.",
  },
  /** `CREATE ROLE` / `ALTER ROLE` / `DROP ROLE` and `GRANT` / `REVOKE` on tables. */
  ROLES: {
    label: "roles and grants",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Manage roles outside sumak.",
  },
  /**
   * `CREATE EXTENSION` / `DROP EXTENSION` — load and unload contrib
   * extensions (`pgcrypto`, `uuid-ossp`, `btree_gist`, `postgis`,
   * `pg_trgm`, …) into a database. PostgreSQL-only; the other three
   * dialects have no analogous concept (MySQL plugins are server-wide
   * and not DDL, MSSQL ditto, SQLite has loadable extensions but
   * they're a connection-level `sqlite3_load_extension` C API rather
   * than SQL DDL).
   */
  EXTENSIONS: {
    label: "CREATE/DROP EXTENSION",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Install the extension outside sumak.",
  },
  /**
   * `ALTER TABLE … ALTER COLUMN` actions. SQLite has no ALTER COLUMN
   * at all; the others differ per action and the printer refuses the
   * unrepresentable ones.
   */
  ALTER_COLUMN: {
    label: "ALTER COLUMN",
    dialects: ["pg", "mysql", "mssql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", mssql: "2019" },
    hint: "Rebuild the table.",
  },
  /**
   * `ALTER TABLE … ADD CONSTRAINT` and `DROP CONSTRAINT`. SQLite has them for CHECK and NOT NULL
   * from 3.53.0 (2026-04-09); the dialect minimum is lower, so a plan that uses them checks the
   * version of the database it runs on.
   */
  ALTER_TABLE_CONSTRAINTS: {
    label: "ALTER TABLE ADD / DROP CONSTRAINT",
    dialects: ["pg", "mysql", "sqlite", "mssql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", sqlite: "3.53.0", mssql: "2019" },
    hint: "Rebuild the table, or use SQLite 3.53 or later.",
  },
  /**
   * `CREATE TYPE … AS ENUM`, `DROP TYPE`, `CREATE DOMAIN`, `DROP
   * DOMAIN` — named user-defined enum and domain types. PostgreSQL-only.
   */
  CUSTOM_TYPES: {
    label: "CREATE TYPE / CREATE DOMAIN",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Use a CHECK constraint or a lookup table.",
  },
  /**
   * `LOCK TABLE [ONLY] name [, …] [IN lock_mode MODE] [NOWAIT]` —
   * PostgreSQL only. MySQL has a different statement; MSSQL uses table hints.
   */
  LOCK_TABLE_STMT: {
    label: "LOCK TABLE",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Lock rows with FOR UPDATE inside a transaction.",
  },
  /**
   * `COPY table FROM STDIN` / `COPY { table | (query) } TO STDOUT`
   * — PostgreSQL only as a SQL statement. MySQL has `LOAD DATA
   * INFILE` (file-path + character-set surface, a different AST
   * shape); SQLite uses CLI shell commands (`.import` / `.export`)
   * which aren't SQL at all; MSSQL has `BULK INSERT` and the `bcp`
   * utility, again a separate surface. The printer refuses on
   * non-PG with a pointer at the dialect-native equivalent.
   *
   * Scope of the first cut: `STDIN` / `STDOUT` only (no `PROGRAM`,
   * no server-side file paths) and the high-value options (`FORMAT`,
   * `FREEZE`, `DELIMITER`, `NULL`, `HEADER`, `QUOTE`, `ESCAPE`,
   * `ENCODING`).
   */
  COPY_STMT: {
    label: "COPY",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Use the bulk loader of your driver.",
  },
  /**
   * `CREATE FUNCTION` with a typed expression body (ADR 005, Phase 1).
   * PostgreSQL only — MySQL has `CREATE FUNCTION` but its grammar
   * diverges (procedural body only, no `LANGUAGE SQL` form, different
   * return-type position); MSSQL similar; SQLite has no `CREATE
   * FUNCTION` statement at all (functions register via the C API).
   * Each non-PG dialect throws `UnsupportedDialectFeatureError`; the
   * dialect-specific grammars are Phase 2 work.
   */
  CREATE_FUNCTION: {
    label: "CREATE FUNCTION (PG typed body)",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Create the function with the tool of your database.",
  },
  /**
   * `CREATE TRIGGER` as standalone DDL referencing a function by name
   * (ADR 005, Phase 1). PostgreSQL only for the first cut — MySQL's
   * trigger grammar embeds the body inline (no `EXECUTE FUNCTION` form
   * and no `FOR EACH STATEMENT`); MSSQL uses a different surface
   * altogether; SQLite has triggers but with a body-inline grammar
   * unique to SQLite. Non-PG dialects throw via this gate.
   */
  CREATE_TRIGGER: {
    label: "CREATE TRIGGER (PG)",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Create the trigger with the tool of your database.",
  },
  /**
   * `LISTEN <channel>` / `UNLISTEN <channel | *>` / `NOTIFY <channel> [,
   * payload]` — PostgreSQL's per-channel async pubsub. Used for cache
   * invalidation, real-time UI updates, and "wake up the worker" signals
   * coordinated through the database itself rather than a separate
   * broker. PG only — MySQL / SQLite / MSSQL have no equivalent
   * primitive in core (MySQL's X Protocol notifications live in a
   * plugin layer with different surface).
   */
  PUBSUB: {
    label: "LISTEN / NOTIFY / UNLISTEN",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Use a queue, or poll.",
  },

  // ── TCL (transactions) ────────────────────────────────────────────
  TX_ISOLATION_INLINE: {
    label: "inline BEGIN ISOLATION LEVEL",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Pass the isolation level to db.transaction().",
  },
  TX_READ_ONLY_INLINE: {
    label: "inline BEGIN READ ONLY",
    dialects: ["pg", "mysql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11" },
    hint: "Open the transaction, then run SET TRANSACTION READ ONLY where it exists.",
  },
  TX_COMMIT_CHAIN: {
    label: "COMMIT AND CHAIN",
    dialects: ["pg", "mysql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11" },
    hint: "Commit, then begin.",
  },
  TX_ROLLBACK_CHAIN: {
    label: "ROLLBACK AND CHAIN",
    dialects: ["pg", "mysql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11" },
    hint: "Roll back, then begin.",
  },
  TX_CONSISTENT_SNAPSHOT: {
    label: "WITH CONSISTENT SNAPSHOT",
    dialects: ["mysql"],
    since: { mysql: "8.4", mariadb: "10.11" },
    hint: "Use a REPEATABLE READ transaction.",
  },
  TX_SQLITE_LOCKING: {
    label: "SQLite BEGIN DEFERRED/IMMEDIATE/EXCLUSIVE",
    dialects: ["sqlite"],
    since: { sqlite: "3.45" },
    hint: "Use a plain BEGIN.",
  },
  TX_DEFERRABLE: {
    label: "DEFERRABLE transaction",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Remove the DEFERRABLE option.",
  },
  TX_RELEASE_SAVEPOINT: {
    label: "RELEASE SAVEPOINT",
    dialects: ["pg", "mysql", "sqlite"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11", sqlite: "3.45" },
    hint: "Skip the release; the savepoint ends with the transaction.",
  },
  TX_SNAPSHOT_ISOLATION: {
    label: "SNAPSHOT isolation",
    dialects: ["mssql"],
    since: { mssql: "2019" },
    hint: "Use another isolation level.",
  },

  // ── EXPLAIN ───────────────────────────────────────────────────────
  EXPLAIN_ANALYZE: {
    label: "EXPLAIN ANALYZE",
    dialects: ["pg", "mysql"],
    since: { pg: "15", mysql: "8.0.18" },
    hint: "Use EXPLAIN without ANALYZE.",
  },
  EXPLAIN_JSON: {
    label: "EXPLAIN (FORMAT JSON)",
    dialects: ["pg", "mysql"],
    since: { pg: "15", mysql: "8.4", mariadb: "10.11" },
    hint: "Use the default format.",
  },
  EXPLAIN_YAML: {
    label: "EXPLAIN (FORMAT YAML)",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Use `json`.",
  },
  EXPLAIN_XML: {
    label: "EXPLAIN (FORMAT XML)",
    dialects: ["pg"],
    since: { pg: "15" },
    hint: "Use `json`.",
  },
  EXPLAIN_TREE: {
    label: "EXPLAIN TREE",
    dialects: ["mysql"],
    since: { mysql: "8.4" },
    hint: "Use the default format.",
  },
  /**
   * `CAST(x AS JSON)`. MariaDB stores `json` as `longtext` and has no such cast.
   */
  CAST_AS_JSON: {
    label: "CAST(… AS JSON)",
    dialects: ["pg", "mysql", "sqlite", "mssql"],
    since: { pg: "15", mysql: "8.4", sqlite: "3.45", mssql: "2019" },
    hint: "Bind the value with sql.json(), or write it to a json column.",
  },
  /**
   * `JSON_VALUE(doc, path RETURNING type)`. MariaDB's `JSON_VALUE` has no `RETURNING` clause.
   */
  JSON_RETURNING_CLAUSE: {
    label: "JSON_VALUE … RETURNING type",
    dialects: ["pg", "mysql"],
    since: { pg: "17", mysql: "8.4" },
    hint: "Wrap the call: CAST(JSON_VALUE(…) AS type).",
  },
  /**
   * A `WITH` clause in front of `UPDATE` or `DELETE`. MariaDB has it from 13.0.
   */
  WITH_BEFORE_UPDATE_DELETE: {
    label: "WITH in front of UPDATE or DELETE",
    dialects: ["pg", "mysql", "sqlite", "mssql"],
    since: { pg: "15", mysql: "8.4", mariadb: "13.0", sqlite: "3.45", mssql: "2019" },
    hint: "Write the subquery inline, or select the ids first and update in a second statement.",
  },
} as const satisfies Record<string, FeatureDef>

export type FeatureName = keyof typeof FEATURES
export type FeatureKey = FeatureName

type PgKnown = ["15", "16", "17", "18", "19"]
type MariadbKnown = ["10.11", "11.4", "11.8", "12.3", "13.0", "13.1", "13.2"]
type Known = { pg: PgKnown; mariadb: MariadbKnown }
type Minimum = { pg: "15"; mariadb: "10.11" }

/** The features whose availability depends on a literal version, and the first version that has each. */
export interface TypedSince {
  MERGE_RETURNING: { pg: "17" }
  RETURNING: { mariadb: "10.11" }
  RETURNING_DELETE: { mariadb: "10.11" }
  RETURNING_UPDATE: { mariadb: "13.0" }
}

type EngineOf<D> = D extends { readonly "~flavor": "mariadb" }
  ? "mariadb"
  : D extends "pg"
    ? "pg"
    : D extends "mysql"
      ? "mysql"
      : D extends "sqlite"
        ? "sqlite"
        : D extends "mssql"
          ? "mssql"
          : never
type VersionOf<D, E> = D extends { readonly "~version": infer V extends string }
  ? V
  : E extends keyof Minimum
    ? Minimum[E]
    : never
type From<T extends readonly string[], Min extends string> = T extends readonly [
  infer H extends string,
  ...infer R extends readonly string[],
]
  ? H extends Min
    ? T
    : From<R, Min>
  : []
type AtLeast<D, E extends keyof Known, Min extends string> =
  VersionOf<D, E> extends From<Known[E], Min>[number] ? true : false
type BaseSupports<
  D extends SQLDialect,
  F extends FeatureName,
> = D extends (typeof FEATURES)[F]["dialects"][number] ? true : false

/**
 * True when feature `F` is supported by dialect `D`, resolved at the type level. A dialect created
 * with a literal `version` (and, for MySQL, `flavor`) is read for the features in {@link TypedSince};
 * every other feature is checked when the statement is printed.
 */
export type Supports<D extends SQLDialect, F extends FeatureName> = D extends SQLDialect
  ? F extends keyof TypedSince
    ? EngineOf<D> extends infer E extends keyof TypedSince[F]
      ? E extends keyof Known
        ? AtLeast<D, E, TypedSince[F][E] & string>
        : BaseSupports<D, F>
      : BaseSupports<D, F>
    : BaseSupports<D, F>
  : never

interface Resolved {
  readonly name: SQLDialect
  readonly engine: Engine
  readonly version: DialectVersion
}

function resolve(dialect: DialectLike): Resolved {
  return typeof dialect === "string"
    ? { name: dialect, engine: dialect, version: MINIMUM_VERSIONS[dialect] }
    : dialect
}

function sinceOf(feature: FeatureKey, engine: Engine): string | undefined {
  return (FEATURES[feature].since as Partial<Record<Engine, string>>)[engine]
}

/**
 * True when the feature exists at the dialect's version. A dialect name means the oldest version
 * sumak supports; a `Dialect` value reads its own `version` and, for MySQL, its flavor.
 */
export function supportsFeature(dialect: DialectLike, feature: FeatureKey): boolean {
  const { engine, version } = resolve(dialect)
  const since = sinceOf(feature, engine)
  return since !== undefined && versionAtLeast(version, since)
}

function joinEngines(engines: readonly string[]): string {
  if (engines.length <= 1) return engines.join("")
  return `${engines.slice(0, -1).join(", ")} or ${engines[engines.length - 1]}`
}

/**
 * The error for a feature the dialect does not have: it names the version or the engines that do.
 * `form` names what the statement wrote, when the label stands for several forms, and `hint` what to
 * do about it, when the hint of the entry does not fit the form or the engine.
 */
export function unsupportedFeature(
  dialect: DialectLike,
  feature: FeatureKey,
  form: string = FEATURES[feature].label,
  hint: string = FEATURES[feature].hint,
): UnsupportedDialectFeatureError {
  const { engine, version } = resolve(dialect)
  const def = FEATURES[feature]
  const since = sinceOf(feature, engine)
  const alternatives = (Object.keys(def.since) as Engine[]).filter((e) => e !== engine)
  if (since !== undefined) {
    return new UnsupportedDialectFeatureError(engine, form, {
      message: `${form} needs ${ENGINE_NAMES[engine]} ${since} or later; this dialect is ${version.raw}. ${hint}`,
      alternatives,
      since,
    })
  }
  const run = alternatives.length > 0 ? ` Run on ${joinEngines(alternatives)}.` : ""
  return new UnsupportedDialectFeatureError(engine, form, {
    message: `${form} is not supported in ${engine} ${version.raw}. ${hint}${run}`,
    alternatives,
  })
}

const MYSQL_FAMILY = ["mysql", "mariadb"] as const satisfies readonly Engine[]

/** The engines of dialect names: `mysql` stands for MySQL and MariaDB. */
export function enginesOf(names: readonly string[]): readonly Engine[] {
  return names.flatMap((name) => (name === "mysql" ? MYSQL_FAMILY : [name as Engine]))
}

/**
 * The error for a form no entry of {@link FEATURES} stands for: a combination of clauses, or an
 * option sumak cannot print here. `runsOn` holds the engines sumak does print it for.
 */
export function unsupportedForm(
  dialect: DialectLike | Engine,
  form: string,
  runsOn: readonly Engine[] = [],
): UnsupportedDialectFeatureError {
  const engine = typeof dialect === "string" ? dialect : dialect.engine
  const alternatives = runsOn.filter((e) => e !== engine)
  const run = alternatives.length > 0 ? `. Run on ${joinEngines(alternatives)}.` : ""
  return new UnsupportedDialectFeatureError(engine, form, {
    message: `${form} is not supported in ${engine}${run}`,
    alternatives,
  })
}

/**
 * Throw {@link UnsupportedDialectFeatureError} if the dialect does not have the feature at its
 * version. Use at the printer entry point for any clause that has unambiguous per-dialect
 * availability.
 */
export function assertFeature(dialect: DialectLike, feature: FeatureKey): void {
  if (!supportsFeature(dialect, feature)) throw unsupportedFeature(dialect, feature)
}

/**
 * Returns the sorted list of dialects that support `feature`. Useful
 * for error messages ("supported by: pg, mysql") and for parity-matrix
 * tests that iterate dialect/feature pairs.
 */
export function dialectsForFeature(feature: FeatureKey): readonly SQLDialect[] {
  return FEATURES[feature].dialects
}

export type { Dialect }
