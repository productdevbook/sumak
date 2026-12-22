import type { FeatureKey } from "../dialect/features.ts"
import type { Codec } from "../schema/codec.ts"
import type { JoinType, OrderDirection, SetOperator } from "../types.ts"
import type { QueryOptions, TableHints, TableSample } from "./hints.ts"

/** @experimental */
export type ASTNode =
  | SelectNode
  | InsertNode
  | UpdateNode
  | DeleteNode
  | MergeNode
  | ExplainNode
  | ExpressionNode

/** @experimental */
export interface ExplainNode {
  type: "explain"
  statement: SelectNode | InsertNode | UpdateNode | DeleteNode
  analyze?: boolean
  /**
   * Plan-output format. Dialect support varies:
   *  - pg: TEXT, JSON, YAML, XML
   *  - mysql: TRADITIONAL (=TEXT), JSON, TREE; only TREE allowed with ANALYZE
   *  - sqlite/mssql: not supported (printer throws)
   */
  format?: "TEXT" | "JSON" | "YAML" | "XML" | "TREE" | "TRADITIONAL"
}

/** @experimental */
export type ExpressionNode =
  | ColumnRefNode
  | LiteralNode
  | BinaryOpNode
  | UnaryOpNode
  | FunctionCallNode
  | ParamNode
  | RawNode
  | SubqueryNode
  | BetweenNode
  | InNode
  | IsNullNode
  | IsJsonNode
  | CaseNode
  | CastNode
  | CollateNode
  | ExistsNode
  | StarNode
  | JsonAccessNode
  | ArrayExprNode
  | WindowFunctionNode
  | AliasedExprNode
  | FullTextSearchNode
  | TupleNode
  | QuantifiedExprNode
  | GroupingExprNode
  | DateIntervalNode
  | JsonFromNode

export interface ColumnRefNode {
  type: "column_ref"
  table?: string
  column: string
  alias?: string
  /**
   * Set right before the printer on a reference to the value of a JSON table function: the engines
   * return it in different types, so the printer converts it.
   */
  element?: JsonElementType
}

export interface LiteralNode {
  type: "literal"
  value: string | number | boolean | null
}

export interface BinaryOpNode {
  type: "binary_op"
  op: string
  left: ExpressionNode
  right: ExpressionNode
  escape?: string
}

export interface UnaryOpNode {
  type: "unary_op"
  op: string
  operand: ExpressionNode
  position: "prefix" | "postfix"
}

export interface FunctionCallNode {
  type: "function_call"
  name: string
  args: ExpressionNode[]
  distinct?: boolean
  filter?: ExpressionNode
  /**
   * Inline ORDER BY inside the argument list — `STRING_AGG(expr, sep
   * ORDER BY x)`. Different clause from {@link withinGroup}; both can
   * appear simultaneously though it's semantically unusual.
   */
  orderBy?: OrderByNode[]
  /**
   * SQL standard ordered-set aggregate clause:
   * `FN(args) WITHIN GROUP (ORDER BY …)`. Used by `PERCENTILE_CONT`,
   * `PERCENTILE_DISC`, `MODE`, and other inverse-distribution
   * aggregates. Structurally separate from `orderBy` (inside the arg
   * list) — both clauses can attach to the same call.
   */
  withinGroup?: OrderByNode[]
  /**
   * SQL:2016 JSON-function `RETURNING <type>` clause —
   * `JSON_VALUE(json, '$.path' RETURNING int)`. Specific to
   * `JSON_VALUE` (and prospective `JSON_QUERY`) callsites; other
   * function names ignore this slot at print time. The value is the
   * raw SQL type name; it flows through {@link validateDataType} in
   * the printer before being emitted, so callers can't inject via
   * this field.
   *
   * Dialect support: PG 17+ and MySQL 8 accept the clause; MSSQL's
   * `JSON_VALUE` always returns nvarchar(4000) and the printer rejects
   * a non-empty `returningType` on that dialect — wrap with `CAST(...)`.
   */
  returningType?: string
  /**
   * SQL standard `EXTRACT(<field> FROM <expr>)` field name —
   * `YEAR`, `MONTH`, `DAY`, `HOUR`, `MINUTE`, `SECOND`, plus dialect-
   * specific extras (`DOW`, `DOY`, `EPOCH`, `ISOYEAR`, `ISODOW`, …
   * on PG). When set, the printer emits the EXTRACT-specific form
   * `EXTRACT(field FROM args[0])` instead of `name(args)`. The field
   * name is validated against an alphanumeric allowlist (no quotes,
   * no spaces) by the builder before reaching the printer.
   *
   * Only meaningful when `name === "EXTRACT"`; other functions ignore
   * this slot at print time.
   */
  extractField?: string
  /**
   * SQL standard `POSITION(<needle> IN <haystack>)` marker. The form
   * uses an `IN` keyword inside the call instead of a comma, so the
   * regular argument-printing path produces invalid SQL. When this
   * flag is set the base printer emits the IN-keyword form
   * `POSITION(args[0] IN args[1])`; MSSQL has no native `POSITION`
   * so its printer translates the same node into `CHARINDEX(needle,
   * haystack)` (regular function call, same 1-based-or-0 semantics).
   *
   * Only meaningful when `name === "POSITION"`; other function names
   * ignore this slot at print time.
   */
  isPositionCall?: boolean
  /**
   * SQL standard `OVERLAY(<target> PLACING <replacement> FROM <from>
   * [FOR <count>])` marker. The form uses `PLACING` / `FROM` / `FOR`
   * keywords inside the call instead of commas. When this flag is set
   * the base printer emits the keyword form; PG, MSSQL, and MySQL 8
   * accept it natively. SQLite has no equivalent and the SQLite
   * printer refuses via {@link OVERLAY_FN}.
   *
   * Only meaningful when `name === "OVERLAY"`; other function names
   * ignore this slot at print time.
   */
  isOverlayCall?: boolean
  /**
   * The sumak function that built this call, for the ones a dialect spells as more than
   * `name(args)`. `sqlFn(name, ...)` never sets it, so a call by name prints as written.
   */
  helper?: FunctionHelper
  /** The caller wrote the name and the type (`sqlFn`), so the result stays as the client gives it. */
  byName?: boolean
  /** `IGNORE NULLS` between the call and its `OVER`. */
  ignoreNulls?: boolean
  rules?: CallRules
  alias?: string
}

/** What is known of an argument next to a value: the type of its column and the codec of it. */
export interface KnownArgument {
  readonly dataType: string | undefined
  readonly codec: Codec | undefined
}

/**
 * How a call prints, binds and reads, given by the module of the function instead of by the
 * printers: an app that does not import the module does not carry it.
 */
export interface CallRules {
  readonly feature: FeatureKey
  /** Printed between the two arguments instead of `name(args)`. */
  readonly operator?: string
  /** Prints the call as `CAST(name(args) AS castTo)`. */
  readonly castTo?: string
  /** What decodes the result; `"argument"`: the first argument does, a function: from its codec. */
  readonly result: Codec | "argument" | ((first: Codec) => Codec | undefined)
  /** Gives a value without a type the one it needs next to the first argument with a known type. */
  readonly bind?: (value: ParamNode, like: KnownArgument | undefined) => ParamNode
}

export type FunctionHelper =
  | "round"
  | "trunc"
  | "lpad"
  | "rpad"
  | "left"
  | "right"
  | "repeat"
  | "random"
  | "atan2"
  | "concatWs"
  | "dateDiffDay"
  | "dateDiffMonth"
  | "dateDiffYear"
  | "jsonContains"
  | "jsonContainedBy"
  | "jsonHasKey"
  | "jsonHasAnyKey"
  | "jsonHasAllKeys"
  | "jsonConcat"
  | "jsonDeletePath"
  | "jsonSet"
  | "l2Distance"
  | "cosineDistance"
  | "negativeInnerProduct"
  | "l1Distance"
  | "textRank"
  | "tsHeadline"
  | "ftsHighlight"

export interface ParamNode {
  type: "param"
  index: number
  value: unknown
  /** The codec of the column this value is bound against; the printer encodes with it. */
  codec?: import("../schema/codec.ts").Codec
  /** `table.column` behind `codec`, named in the error an unencodable value throws. */
  column?: string
  /** The type of the column this value is bound against, set for SQL Server only. */
  paramType?: import("../types.ts").ParamType
  /**
   * Set in a schema with a `.sensitive()` column when the value is bound against a column that is
   * not one: only then may a log print it.
   */
  visible?: boolean
  /** PostgreSQL only: the type the placeholder is cast to (`$1::jsonb`). */
  castType?: string
  /**
   * SQLite only: the type the placeholder is cast to where no column gives it its affinity. Text
   * never equals a number there.
   */
  affinity?: "integer" | "numeric"
  /**
   * Set by the builder on the values of a GROUP BY expression: a copy of the expression holds the same
   * object, and PostgreSQL and SQL Server then bind the value once.
   */
  repeat?: object
}

export interface RawNode {
  type: "raw"
  sql: string
  params: unknown[]
  /** The name given to `.label()`; carried on query events and never printed by the printer. */
  label?: string
  /** Expressions embedded in `sql`, each where its placeholder stands; the printer prints them. */
  exprs?: ExpressionNode[]
  /** As `repeat` of a `param`, for all `params` together. */
  repeat?: object
}

export interface SubqueryNode {
  type: "subquery"
  query: SelectNode
  alias?: string
  columnAliases?: string[]
}

export interface BetweenNode {
  type: "between"
  expr: ExpressionNode
  low: ExpressionNode
  high: ExpressionNode
  negated: boolean
  symmetric?: boolean
}

export interface InNode {
  type: "in"
  expr: ExpressionNode
  values: ExpressionNode[] | SelectNode
  negated: boolean
  /** PostgreSQL only: bind the values as one array of this element type. */
  arrayType?: string
}

export interface IsNullNode {
  type: "is_null"
  expr: ExpressionNode
  negated: boolean
}

/**
 * `expr IS [NOT] JSON [VALUE | SCALAR | ARRAY | OBJECT]` — SQL:2016
 * predicate that tests whether a string-or-JSON expression is valid
 * JSON, optionally constraining the JSON kind. `kind` undefined emits
 * the bare `IS JSON` form (any JSON value).
 *
 * Dialect-gated: PG 16+, MySQL 8+, MSSQL all support every variant.
 * SQLite has no equivalent and the SQLite printer refuses.
 */
export interface IsJsonNode {
  type: "is_json"
  expr: ExpressionNode
  /** Omit for bare `IS JSON`. */
  kind?: "value" | "scalar" | "array" | "object"
  negated: boolean
}

export interface CaseNode {
  type: "case"
  operand?: ExpressionNode
  whens: { condition: ExpressionNode; result: ExpressionNode }[]
  else_?: ExpressionNode
}

export interface CastNode {
  type: "cast"
  expr: ExpressionNode
  dataType: string
  /**
   * A value on its way through a page cursor. `"text"` writes it as text that keeps every digit;
   * `"value"` turns that text back into `dataType`. Each printer picks what its database needs.
   */
  exact?: "text" | "value"
}

export interface CollateNode {
  type: "collate"
  expr: ExpressionNode
  collation: string
}

export interface ExistsNode {
  type: "exists"
  query: SelectNode
  negated: boolean
}

/**
 * How a column goes into a JSON object so that the value read back equals the value a flat select
 * returns: JSON has no 64-bit integer, decimal or binary type, so those travel as text.
 */
export type JsonShape =
  | "plain"
  | "int64"
  | "numeric"
  | "money"
  | "float"
  | "binary"
  | "json"
  | "nested"
  | "time"
  | "text"
  | "textArray"

/** One property of the objects a `json_from` makes. */
export interface JsonOutput {
  readonly name: string
  readonly shape: JsonShape
}

/** The rows of a query as one JSON value: an array of objects, or one object or NULL. */
export interface JsonFromNode {
  type: "json_from"
  kind: "array" | "object"
  query: SelectNode
  /** One per select-list item of `query`, filled in when the statement is compiled. */
  outputs?: readonly JsonOutput[]
}

export interface StarNode {
  type: "star"
  table?: string
}

export type FullTextSearchMode = "natural" | "boolean" | "expansion" | "web"

export interface FullTextSearchNode {
  type: "full_text_search"
  columns: ExpressionNode[]
  query: ExpressionNode
  mode?: FullTextSearchMode
  language?: string
  alias?: string
}

export interface TupleNode {
  type: "tuple"
  elements: ExpressionNode[]
}

/**
 * Inline `VALUES (...), (...)` clause used as a derived table in
 * FROM: `FROM (VALUES (1, 'a'), (2, 'b')) AS t(id, name)`. Rows
 * are tuples of expressions; all rows must have the same arity
 * (builder enforces). `alias` + `columnAliases` name the derived
 * table and its columns — required on every dialect we support.
 */
export interface ValuesClauseNode {
  type: "values_clause"
  /** Each row is a tuple of expressions; the row count must be ≥ 1. */
  rows: ExpressionNode[][]
  alias: string
  columnAliases: string[]
}

export type JsonElementType = "integer" | "number" | "text" | "json"

/** A set-returning function in FROM or a join. `alias` and `columns` name the table it makes. */
export interface TableFunctionNode {
  type: "table_function"
  fn: "generate_series" | "unnest" | "json_elements" | "json_entries" | "string_split"
  args: ExpressionNode[]
  alias: string
  columns: string[]
  /** The type `json_elements` reads each element as. */
  element?: JsonElementType
  /** `WITH ORDINALITY`: the last column is the position. */
  ordinality?: boolean
}

/**
 * `GROUPING SETS ((a, b), (a), ())` / `CUBE(a, b)` / `ROLLUP(a, b)` —
 * multi-dimensional grouping extensions to GROUP BY. Stored as a
 * special expression node so the `SelectNode.groupBy` slot can hold
 * a mix of regular column expressions and these grouping constructs.
 * Each entry in the `sets` field is a "group" (a list of columns
 * evaluated together). An empty group means "one total row" — legal
 * inside GROUPING SETS, not meaningful for CUBE/ROLLUP.
 *
 * Feature-matrix gated: PG / MSSQL support all three; SQLite has
 * `ROLLUP` and `CUBE` (3.46+) but not `GROUPING SETS`; MySQL has
 * `WITH ROLLUP` on GROUP BY with a syntactic twist — we reject
 * GROUPING SETS / CUBE on MySQL and render ROLLUP via a printer
 * override to the `GROUP BY ... WITH ROLLUP` form.
 */
export interface GroupingExprNode {
  type: "grouping"
  kind: "grouping_sets" | "cube" | "rollup"
  sets: ExpressionNode[][]
}

/**
 * Calendar-interval arithmetic — `expr ± N <unit>`.
 *
 * Every supported dialect can add an interval to a timestamp, but the
 * surface syntax is fundamentally different on each:
 *
 *  - PG:     `expr + INTERVAL '7 days'`
 *  - MySQL:  `DATE_ADD(expr, INTERVAL 7 DAY)`
 *  - MSSQL:  `DATEADD(day, 7, expr)`
 *  - SQLite: `datetime(expr, '+7 days')`
 *
 * Encoding the operation as a structural node (rather than a
 * FunctionCallNode with a magic name) keeps the four printer
 * overrides clean — each dialect emits its native shape from a single
 * AST shape. The builder normalizes `dateSub` into a `DateIntervalNode`
 * with a negated `amount`, so the printer only has to render one
 * direction.
 *
 * `amount` is a JS number captured at build time (NOT a parameterised
 * expression). Most dialects treat the value as part of the SQL plan
 * cache key — substituting a placeholder degrades planner reuse and on
 * SQLite would force the literal to be string-formatted at execution
 * time anyway. The builder validates `amount` is a finite integer
 * before constructing the node so injection via a non-integer cannot
 * sneak through. `unit` is a closed enum.
 */
export interface DateIntervalNode {
  type: "date_interval"
  expr: ExpressionNode
  /** Finite integer; may be negative (dateSub() compiles to a negative amount). */
  amount: number
  unit: "year" | "month" | "week" | "day" | "hour" | "minute" | "second"
  alias?: string
}

/**
 * Quantified subquery / array comparison — `col <op> ANY(...)` or
 * `col <op> ALL(...)`. The operand is either a subquery (`ANY (SELECT
 * ... FROM ...)`) or an array expression (`ANY (ARRAY[1,2,3])` /
 * `ANY ($1)` where $1 is bound to a driver array). Supported on PG
 * and, for array operand, on MySQL 8+; MSSQL / SQLite reject it at
 * compile time via the feature matrix.
 */
export interface QuantifiedExprNode {
  type: "quantified"
  quantifier: "ANY" | "ALL" | "SOME"
  operand: SubqueryNode | ArrayExprNode | ParamNode | RawNode | LiteralNode
}

export interface AliasedExprNode {
  type: "aliased_expr"
  expr: ExpressionNode
  alias: string
}

export type TemporalClause =
  | { kind: "as_of"; timestamp: ExpressionNode }
  | { kind: "from_to"; start: ExpressionNode; end: ExpressionNode }
  | { kind: "between"; start: ExpressionNode; end: ExpressionNode }
  | { kind: "contained_in"; start: ExpressionNode; end: ExpressionNode }
  | { kind: "all" }

export interface TableRefNode {
  type: "table_ref"
  name: string
  alias?: string
  schema?: string
  /** The database of a table in another database: SQL Server and MySQL only. */
  catalog?: string
  temporal?: TemporalClause
  sample?: TableSample
  hints?: TableHints
}

/** A source of a joined or multi-table statement. */
export type SourceNode = TableRefNode | SubqueryNode | ValuesClauseNode | TableFunctionNode

export interface JoinNode {
  type: "join"
  joinType: JoinType
  table: SourceNode
  on?: ExpressionNode
  lateral?: boolean
}

export interface JsonAccessNode {
  type: "json_access"
  expr: ExpressionNode
  path: string
  operator: "->" | "->>" | "#>" | "#>>"
  alias?: string
}

export interface ArrayExprNode {
  type: "array_expr"
  elements: ExpressionNode[]
}

export type FrameKind = "ROWS" | "RANGE" | "GROUPS"
export type FrameBound =
  | { type: "unbounded_preceding" }
  | { type: "preceding"; value: number }
  | { type: "current_row" }
  | { type: "following"; value: number }
  | { type: "unbounded_following" }

/**
 * Optional SQL:2011 `EXCLUDE` clause that trims rows out of an
 * already-computed frame. Applies *after* the start/end bounds pick
 * a candidate window of rows.
 *
 * - `"no_others"` — keep everything (the implicit default; emitted
 *   explicitly only if the user asks for it).
 * - `"current_row"` — drop the current row from the frame.
 * - `"group"` — drop the current row **and** its peers (rows with the
 *   same `ORDER BY` keys).
 * - `"ties"` — drop the peers but keep the current row.
 *
 * Supported on PG and SQLite. MySQL 8 and MSSQL have no frame-exclude
 * grammar — their printers throw via the `FRAME_EXCLUDE` feature flag.
 */
export type FrameExclude = "no_others" | "current_row" | "group" | "ties"

export interface FrameSpec {
  kind: FrameKind
  start: FrameBound
  end?: FrameBound
  exclude?: FrameExclude
}

/**
 * `<window-fn>() OVER (...)` or `<window-fn>() OVER name`.
 *
 * Two shapes share this node — discriminated by `windowName`:
 *
 *  - **Inline window**: `partitionBy` / `orderBy` / `frame` describe the
 *    spec right there. `windowName` is undefined.
 *  - **Named-window reference**: `windowName` points at a definition
 *    registered on the surrounding `SelectNode.windows`. The printer
 *    emits `OVER <name>` and ignores the inline `partitionBy` /
 *    `orderBy` / `frame` slots (which builders leave empty for this
 *    case). The named entry on the SelectNode carries the actual spec
 *    so downstream traversal sees a single source of truth.
 *
 * Picking option A (reuse this node) over a separate `WindowRefNode`
 * keeps every AST consumer — visitor, walker, transformer, every
 * dialect printer — on one switch case. Adding a sibling node would
 * have meant touching ~6 more exhaustive switches purely to route the
 * same downstream emit.
 */
export interface WindowFunctionNode {
  type: "window_function"
  fn: FunctionCallNode
  partitionBy: ExpressionNode[]
  orderBy: OrderByNode[]
  frame?: FrameSpec
  alias?: string
  /**
   * When set, this window-function call references a named window
   * registered on the surrounding SELECT's `windows` slot. The printer
   * emits `OVER <windowName>` and treats `partitionBy` / `orderBy` /
   * `frame` as empty regardless of their content.
   */
  windowName?: string
}

/**
 * A `WINDOW w AS (PARTITION BY x ORDER BY y)` clause entry. Lives on
 * `SelectNode.windows` and is referenced by `WindowFunctionNode` calls
 * via the `windowName` discriminator.
 *
 * `baseName` carries SQL:2003 window-inheritance: `WINDOW w2 AS (w
 * ORDER BY y)` parses as "start from `w`, then add ORDER BY y". The
 * spec restricts what the inheriting window may override — the
 * derived window must not redeclare `PARTITION BY` and (if `w`
 * already has `ORDER BY`) must not redeclare `ORDER BY` — but the AST
 * stores the literal user intent and the printer copies the layers
 * verbatim. Dialects that disagree (none of pg/mysql/sqlite reject
 * the well-formed cases we surface) are guarded at the builder layer.
 */
export interface NamedWindow {
  name: string
  partitionBy: ExpressionNode[]
  orderBy: OrderByNode[]
  frame?: FrameSpec
  baseName?: string
}

export interface OrderByNode {
  expr: ExpressionNode
  direction: OrderDirection
  nulls?: "FIRST" | "LAST"
}

export interface CTENode {
  name: string
  query: SelectNode
  recursive: boolean
  /** `AS MATERIALIZED` when true, `AS NOT MATERIALIZED` when false. */
  materialized?: boolean
  /** The column list after the name. */
  columns?: string[]
  search?: CteSearch
  cycle?: CteCycle
}

/** `SEARCH DEPTH FIRST BY … SET …` */
export interface CteSearch {
  by: string[]
  order: "depth" | "breadth"
  set: string
}

/** `CYCLE … SET … USING …` */
export interface CteCycle {
  columns: string[]
  set: string
  using: string
}

export type LockMode = "UPDATE" | "SHARE" | "NO KEY UPDATE" | "KEY SHARE"

export interface LockClause {
  mode: LockMode
  skipLocked?: boolean
  noWait?: boolean
  /**
   * Tables to lock (PostgreSQL `FOR UPDATE OF t1, t2`). When unset, the
   * lock applies to every row that would be returned — standard behavior.
   * Used to avoid deadlocks in multi-table joins where only one side
   * actually needs row-level locking.
   */
  of?: string[]
}

/**
 * Bitmap flags attached to SELECT/UPDATE/DELETE nodes to carry builder
 * intent through plugin transforms. Inspired by TypeScript-Go's `NodeFlags`:
 * a single integer lets plugins signal state (idempotency tokens).
 *
 * For mutually-exclusive modes (e.g. soft-delete filter mode), use the
 * dedicated field on the node (e.g. `softDeleteMode`) instead of flags —
 * those are tri-state, not bits.
 *
 * Treat as internal — sumak builders set and read these; user code
 * generally shouldn't.
 *
 * @experimental
 */
export const QueryFlags = {
  None: 0,
  /** Plugin has already injected its soft-delete filter — don't double-apply. */
  SoftDeleteApplied: 1,
  /** Plugin has already injected its multi-tenant filter — don't double-apply. */
  MultiTenantApplied: 2,
  /** Plugin has already injected its optimistic-lock predicate + SET. */
  OptimisticLockApplied: 4,
  /**
   * Builder called `.crossTenant({ reason })` to opt this query out of
   * multiTenant({ strict: true })'s JOIN allow-list check. The flag
   * records caller intent; audit/observability hooks see
   * `QueryFlags.CrossTenantOptOut` on the AST so cross-tenant traffic
   * is tracked even when allowed.
   */
  CrossTenantOptOut: 8,
  /**
   * The {@link caslAuthz} plugin already injected its CASL-derived
   * WHERE into this node. Guards against double-application when the
   * PluginManager recurses into inner SELECTs (CTEs, subqueries) and
   * re-runs the chain — without this flag, nested SELECTs over the
   * same table would accumulate `AND casl_where` on every pass.
   */
  CaslAuthzApplied: 16,
} as const
export type QueryFlags = number

/**
 * Soft-delete filter mode carried on SELECT/UPDATE nodes. Tri-state: only
 * one mode is ever active per query, so an enum is safer than two flag
 * bits that could be set simultaneously.
 *
 * - `"exclude"` (default, unset) — standard filter: `WHERE deleted_at IS NULL`.
 * - `"include"` — bypass the filter entirely (`.includeDeleted()`).
 * - `"only"`    — invert the filter (`.onlyDeleted()`): only deleted rows.
 */
export type SoftDeleteMode = "include" | "only"

/**
 * A compound query is a left-deep tree. The carrier `SelectNode` is the leftmost operand
 * (its own ORDER BY / LIMIT / OFFSET apply to the whole result); `query` is the right operand
 * of the last operation and `left` holds the operations applied before it, so
 * `a.union(b).intersect(c)` is `{ op: INTERSECT, query: c, left: { op: UNION, query: b } }`.
 * A right operand that is itself a compound is a grouped operand.
 */
export interface SetOperation {
  op: SetOperator
  query: SelectNode
  left?: SetOperation
}

/** @experimental */
export interface SelectNode {
  type: "select"
  distinct: boolean
  distinctOn?: ExpressionNode[]
  columns: ExpressionNode[]
  from?:
    | TableRefNode
    | SubqueryNode
    | ValuesClauseNode
    | TableFunctionNode
    | import("./graph-nodes.ts").GraphTableNode
  joins: JoinNode[]
  where?: ExpressionNode
  groupBy: ExpressionNode[]
  having?: ExpressionNode
  orderBy: OrderByNode[]
  limit?: ExpressionNode
  /** `FETCH FIRST n ROWS WITH TIES`: the rows tied with the last one of `limit` are kept. */
  withTies?: boolean
  offset?: ExpressionNode
  ctes: CTENode[]
  setOp?: SetOperation
  lock?: LockClause
  /**
   * `WINDOW w AS (...), w2 AS (w ORDER BY ...)` clause — SQL:2003 named
   * window definitions referenced by `WindowFunctionNode.windowName`.
   * The printer emits this list between ORDER BY and LIMIT per the
   * PG/MySQL/SQLite grammar; MSSQL doesn't support the clause so the
   * MSSQL printer throws when it sees a non-empty `windows`.
   */
  windows?: NamedWindow[]
  /** @see QueryFlags */
  flags?: QueryFlags
  /** User-specified soft-delete filter mode. Unset = normal filter. */
  softDeleteMode?: SoftDeleteMode
  /** The reason given to `.crossTenant()`. */
  crossTenantReason?: string
  /** The name given to `.label()`; carried on query events and never printed by the printer. */
  label?: string
  /** Hints for the whole statement. */
  options?: QueryOptions
  /**
   * Set by `relations()`: checks this subquery against the statements around it, outermost first,
   * once every CTE and alias is known. It travels on the node so that no other query carries it.
   *
   * @internal
   */
  guard?: (self: SelectNode, around: readonly ASTNode[], engine: string | undefined) => void
}

export type InsertMode =
  | "INSERT"
  | "INSERT OR IGNORE"
  | "INSERT OR REPLACE"
  | "INSERT OR ABORT"
  | "INSERT OR ROLLBACK"
  | "INSERT OR FAIL"

/** @experimental */
export interface InsertNode {
  type: "insert"
  insertMode?: InsertMode
  table: TableRefNode
  columns: string[]
  values: ExpressionNode[][]
  returning: ExpressionNode[]
  onConflict?: OnConflictNode
  onDuplicateKeyUpdate?: { column: string; value: ExpressionNode }[]
  ctes: CTENode[]
  source?: SelectNode
  defaultValues?: boolean
  /**
   * Set to send `values` as one array per column: `SELECT * FROM unnest($1::int4[], …)`.
   * PostgreSQL only. `types` holds the element type of each column, filled in from the schema when
   * the statement is compiled; a column without one holds the same expression in every row.
   */
  unnest?: { readonly types?: readonly (string | undefined)[] }
  /**
   * SQL:2003 `OVERRIDING { SYSTEM | USER } VALUE` clause. Sits between
   * the column list and `VALUES` / `SELECT`. `"SYSTEM"` lets an INSERT
   * provide a value for a column declared `GENERATED ALWAYS AS IDENTITY`
   * (which normally rejects user-supplied values); `"USER"` forces the
   * system value even if the user supplied one for a `GENERATED BY
   * DEFAULT AS IDENTITY` column. PG-only — MySQL/SQLite have no
   * identity-column-overriding grammar (their auto-increment columns
   * accept user values directly); MSSQL has the separate `SET
   * IDENTITY_INSERT` statement. Guarded by the `INSERT_OVERRIDING`
   * feature flag.
   */
  overriding?: "SYSTEM" | "USER"
  /** @see QueryFlags */
  flags?: QueryFlags
  /** The name given to `.label()`; carried on query events and never printed by the printer. */
  label?: string
}

/** A unique key of the target table. */
export interface ConflictKey {
  columns: string[]
  /** The columns the database numbers when an insert leaves them out. */
  identity: string[]
  /** Why a MERGE cannot match on the key. */
  problem?: "nullable" | "filtered" | "expression"
}

export interface OnConflictNode {
  columns: string[]
  constraint?: string
  /** The predicate of a partial unique index, printed after the columns. `where` is the one of DO UPDATE. */
  targetWhere?: ExpressionNode
  action: "nothing" | { set: { column: string; value: ExpressionNode }[] }
  where?: ExpressionNode
  /** Every unique key the schema declares; set for SQL Server, which prints a MERGE. */
  keys?: ConflictKey[]
}

/** @experimental */
export interface UpdateNode {
  type: "update"
  table: TableRefNode
  set: { column: string; value: ExpressionNode }[]
  where?: ExpressionNode
  returning: ExpressionNode[]
  /** The first source; every further one is a `CROSS` entry of `joins`. */
  from?: SourceNode
  joins: JoinNode[]
  ctes: CTENode[]
  orderBy?: OrderByNode[]
  limit?: ExpressionNode
  /** The primary key of the schema, set with `limit`; empty when the table has none. */
  primaryKey?: string[]
  /** @see QueryFlags */
  flags?: QueryFlags
  /** User-specified soft-delete filter mode. Unset = normal filter. */
  softDeleteMode?: SoftDeleteMode
  /** The statement may write every row: set by `.allRows()`, checked after the plugins have run. */
  allRows?: boolean
  /** The name given to `.label()`; carried on query events and never printed by the printer. */
  label?: string
}

/** @experimental */
export interface DeleteNode {
  type: "delete"
  table: TableRefNode
  where?: ExpressionNode
  returning: ExpressionNode[]
  ctes: CTENode[]
  /** The first source; every further one is a `CROSS` entry of `joins`. */
  using?: SourceNode
  joins: JoinNode[]
  orderBy?: OrderByNode[]
  limit?: ExpressionNode
  /** The primary key of the schema, set with `limit`; empty when the table has none. */
  primaryKey?: string[]
  /** @see QueryFlags */
  flags?: QueryFlags
  /** The statement may write every row: set by `.allRows()`, checked after the plugins have run. */
  allRows?: boolean
  /** The name given to `.label()`; carried on query events and never printed by the printer. */
  label?: string
}

export interface MergeWhenMatched {
  type: "matched"
  condition?: ExpressionNode
  action: "update" | "delete"
  set?: { column: string; value: ExpressionNode }[]
}

export interface MergeWhenNotMatched {
  type: "not_matched"
  condition?: ExpressionNode
  columns: string[]
  values: ExpressionNode[]
}

/**
 * `WHEN NOT MATCHED BY SOURCE` — fires for target rows with no source match.
 *
 * Shape mirrors {@link MergeWhenMatched}: the row already exists in the
 * target, so the only meaningful actions are UPDATE or DELETE (an INSERT
 * makes no sense — there's nothing to insert *from*). Supported natively
 * by PostgreSQL 17+ and MSSQL; rejected by MySQL/SQLite at the dialect
 * layer since neither implements ANSI MERGE.
 */
export interface MergeWhenNotMatchedBySource {
  type: "not_matched_by_source"
  condition?: ExpressionNode
  action: "update" | "delete"
  set?: { column: string; value: ExpressionNode }[]
}

/** @experimental */
export interface MergeNode {
  type: "merge"
  target: TableRefNode
  source: TableRefNode | SubqueryNode
  sourceAlias: string
  on: ExpressionNode
  whens: (MergeWhenMatched | MergeWhenNotMatched | MergeWhenNotMatchedBySource)[]
  /**
   * SQL:2023 `RETURNING` projection on MERGE. PG 17+ emits the
   * standard form natively, including the PG-only `merge_action()`
   * projection (the `mergeAction()` builder helper) that returns the
   * branch that fired (`'INSERT' | 'UPDATE' | 'DELETE'`). MSSQL
   * rewrites the same slot to its `OUTPUT` clause at print time, with
   * bare column refs defaulting to `INSERTED.<col>` (the post-action
   * row); the `$action` pseudo-column has its own helper
   * (`mergeActionMssql()` — separate from `mergeAction()` because the
   * two compile to different syntax). MySQL/SQLite have no `MERGE`,
   * so the question doesn't arise.
   */
  returning: ExpressionNode[]
  ctes: CTENode[]
  /** @see QueryFlags — used by soft-delete plugin for idempotency. */
  flags?: QueryFlags
  /** The name given to `.label()`; carried on query events and never printed by the printer. */
  label?: string
}

/** @internal */
export function tableRef(name: string, alias?: string, schema?: string): TableRefNode {
  return Object.freeze({ type: "table_ref" as const, name, alias, schema })
}

/** @internal */
export function createSelectNode(): SelectNode {
  return {
    type: "select",
    distinct: false,
    columns: [],
    joins: [],
    groupBy: [],
    orderBy: [],
    ctes: [],
  }
}
