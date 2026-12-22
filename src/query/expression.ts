import {
  cast as rawCast,
  col as rawCol,
  exists as rawExists,
  lit as rawLit,
  not as rawNot,
  param as rawParam,
} from "../ast/expression.ts"
import type {
  ExpressionNode,
  FrameSpec,
  FunctionCallNode,
  OrderByNode,
  SelectNode,
  WindowFunctionNode,
} from "../ast/nodes.ts"
import { brandExpression, isExpression as isBrandedExpression } from "../ast/typed-expression.ts"
import type { PlaceholderMarker } from "../builder/compiled.ts"
import { InvalidExpressionError, InvalidArgumentError } from "../errors.ts"
import { checkFrame } from "../utils/integer.ts"
import { assertLikeEscape, escapeLike } from "../utils/like.ts"
import { quote } from "../utils/quote.ts"
import { deepFreeze } from "./freeze.ts"

/** Anything that carries an AST node and a phantom value type: this class, and the branded `Expression<T>` of ast/typed-expression. */
export interface ExpressionLike<T> {
  readonly __type: T
  readonly node: ExpressionNode
}

/** A SELECT whose output row is `R`: what subqueries, CTEs and set operations accept. */
export interface RowSource<R> {
  readonly __row: R
  build(): SelectNode
}

/**
 * What a comparison accepts on its right-hand side: a plain value of the column's own type (never
 * `null`: that is `isNull()`), or an expression of that type, nullable or not.
 */
export type NonNullOperand<T> =
  | NonNullable<T>
  | ExpressionLike<NonNullable<T> | null>
  | PlaceholderMarker

export type NumberResult<T> = null extends T ? number | null : number

export interface WindowSpec {
  partitionBy?: readonly ExpressionLike<unknown>[]
  orderBy?: readonly (OrderTerm<unknown> | ExpressionLike<unknown>)[]
  frame?: FrameSpec
}

export type JsonKey<T, K extends string> = NonNullable<T> extends Record<K, infer V> ? V : unknown

// The brand is a module-private symbol of ast/typed-expression; reading it off a
// branded value lets these instances pass `isExpression()` without exporting it.
const BRAND = Object.getOwnPropertySymbols(brandExpression({ type: "literal", value: null }))[0]!

export class OrderTerm<T> {
  declare readonly __type: T
  readonly node: ExpressionNode
  readonly direction: "ASC" | "DESC"
  readonly nulls: "FIRST" | "LAST" | undefined

  constructor(node: ExpressionNode, direction: "ASC" | "DESC", nulls?: "FIRST" | "LAST") {
    this.node = node
    this.direction = direction
    this.nulls = nulls
  }

  nullsFirst(): OrderTerm<T> {
    return new OrderTerm<T>(this.node, this.direction, "FIRST")
  }

  nullsLast(): OrderTerm<T> {
    return new OrderTerm<T>(this.node, this.direction, "LAST")
  }
}

export class Aliased<T, A extends string> {
  declare readonly __type: T
  readonly node: ExpressionNode
  readonly alias: A

  constructor(node: ExpressionNode, alias: A) {
    this.node = node
    this.alias = alias
  }
}

function autoParam(value: unknown): ExpressionNode {
  return Object.freeze(rawParam(0, value))
}

function rowNode(value: unknown): ExpressionNode {
  if (!Array.isArray(value)) {
    throw new InvalidArgumentError(
      `.in() of a tuple takes one array per row, such as [[1, "a"], [2, "b"]]; got ${typeof value}.`,
    )
  }
  const elements = value.map((v) => (isBrandedExpression(v) ? v.node : autoParam(v)))
  Object.freeze(elements)
  return Object.freeze({ type: "tuple", elements })
}

function binary(op: string, left: ExpressionNode, right: ExpressionNode): ExpressionNode {
  return Object.freeze({ type: "binary_op", op, left, right }) as ExpressionNode
}

function operandNode(value: unknown, method: string): ExpressionNode {
  if (value === null || value === undefined) {
    throw new InvalidArgumentError(
      `.${method}(${String(value)}) compares with NULL, which is never true. Use .isNull() or .isNull({ negate: true }).`,
    )
  }
  if (isBrandedExpression(value)) {
    if (isNullParam(value.node)) {
      throw new InvalidArgumentError(
        `.${method}(val(null)) compares with NULL, which is never true. Use .isNull() or .isNull({ negate: true }).`,
      )
    }
    return value.node
  }
  return autoParam(value)
}

const LIKE_ESCAPE = "\\"

function escapedText(text: unknown, method: string): string {
  if (typeof text === "string") return escapeLike(text, LIKE_ESCAPE)
  throw new InvalidArgumentError(
    `.${method}() takes a string; got ${text === null ? "null" : typeof text}.`,
  )
}

function likeOf(
  left: ExpressionNode,
  pattern: ExpressionNode,
  opts: { negate?: boolean; insensitive?: boolean } | undefined,
  escape: string | undefined,
): Expression<boolean> {
  const like = opts?.insensitive === true ? "ILIKE" : "LIKE"
  const node = binary(opts?.negate === true ? `NOT ${like}` : like, left, pattern)
  return boolean(escape === undefined ? node : frozen({ ...node, escape } as ExpressionNode))
}

function isNullParam(node: ExpressionNode): boolean {
  return node.type === "param" && node.value === null
}

function frozen<N extends object>(node: N): N {
  return Object.freeze(node)
}

const NULL_TREATMENT_FUNCTIONS: ReadonlySet<string> = new Set([
  "LAG",
  "LEAD",
  "FIRST_VALUE",
  "LAST_VALUE",
  "NTH_VALUE",
])

export class Expression<T> implements ExpressionLike<T> {
  declare readonly __type: T
  readonly node: ExpressionNode

  constructor(node: ExpressionNode) {
    this.node = Object.isFrozen(node) ? node : deepFreeze(node)
  }

  eq(value: NonNullOperand<T>): Expression<boolean> {
    return boolean(binary("=", this.node, operandNode(value, "eq")))
  }

  neq(value: NonNullOperand<T>): Expression<boolean> {
    return boolean(binary("!=", this.node, operandNode(value, "neq")))
  }

  gt(value: NonNullOperand<T>): Expression<boolean> {
    return boolean(binary(">", this.node, operandNode(value, "gt")))
  }

  gte(value: NonNullOperand<T>): Expression<boolean> {
    return boolean(binary(">=", this.node, operandNode(value, "gte")))
  }

  lt(value: NonNullOperand<T>): Expression<boolean> {
    return boolean(binary("<", this.node, operandNode(value, "lt")))
  }

  lte(value: NonNullOperand<T>): Expression<boolean> {
    return boolean(binary("<=", this.node, operandNode(value, "lte")))
  }

  /**
   * Compares with a LIKE pattern: `%` is any text and `_` any character. The pattern is a
   * string, bound as it is, or an expression such as another column. User input given here can
   * bring its own wildcards: use `contains()`, `startsWith()` or `endsWith()` for it.
   *
   * `insensitive` ignores case on every database but SQLite, whose `LIKE` already ignores ASCII
   * case: `ILIKE` on PostgreSQL, `LOWER(a) LIKE LOWER(b)` on MySQL, MariaDB and SQL Server, where
   * an index on the column may then not be used.
   *
   * @example
   * ```ts
   * db.selectFrom("users")
   *   .select("id")
   *   .where(({ users }) => users.email.like("%@example.com"))
   *   .toSQL()
   * // SELECT "id" FROM "users" WHERE ("email" LIKE $1)
   * // params: ["%@example.com"]
   *
   * mysqlDb.selectFrom("users")
   *   .select("id")
   *   .where(({ users }) => users.name.like("a%", { insensitive: true }))
   *   .toSQL()
   * // SELECT `id` FROM `users` WHERE (LOWER(`name`) LIKE LOWER(?))
   * // params: ["a%"]
   * ```
   */
  like(
    this: Expression<string | null>,
    pattern: string | ExpressionLike<string | null>,
    opts?: { negate?: boolean; insensitive?: boolean; escape?: string },
  ): Expression<boolean> {
    if (opts?.escape !== undefined) assertLikeEscape(opts.escape)
    const right = isBrandedExpression(pattern) ? pattern.node : autoParam(pattern)
    return likeOf(this.node, right, opts, opts?.escape)
  }

  /**
   * Whether the text holds `text`. The `%`, `_` and `[` in it are escaped, so they match
   * themselves. `insensitive` ignores case as in `like()`.
   *
   * @example
   * ```ts
   * db.selectFrom("users")
   *   .select("id")
   *   .where(({ users }) => users.name.contains("50%"))
   *   .toSQL()
   * // SELECT "id" FROM "users" WHERE ("name" LIKE $1 ESCAPE '\')
   * // params: ["%50\\%%"]
   * ```
   */
  contains(
    this: Expression<string | null>,
    text: string,
    opts?: { insensitive?: boolean; negate?: boolean },
  ): Expression<boolean> {
    return likeOf(this.node, autoParam(`%${escapedText(text, "contains")}%`), opts, LIKE_ESCAPE)
  }

  /**
   * Whether the text begins with `text`, matched literally as in `contains()`. The pattern
   * has no leading wildcard, so an index on the column can serve it.
   *
   * @example
   * ```ts
   * db.selectFrom("users")
   *   .select("id")
   *   .where(({ users }) => users.name.startsWith("Ada"))
   *   .toSQL()
   * // SELECT "id" FROM "users" WHERE ("name" LIKE $1 ESCAPE '\')
   * // params: ["Ada%"]
   * ```
   */
  startsWith(
    this: Expression<string | null>,
    text: string,
    opts?: { insensitive?: boolean; negate?: boolean },
  ): Expression<boolean> {
    return likeOf(this.node, autoParam(`${escapedText(text, "startsWith")}%`), opts, LIKE_ESCAPE)
  }

  /**
   * Whether the text ends with `text`, matched literally as in `contains()`.
   *
   * @example
   * ```ts
   * db.selectFrom("users")
   *   .select("id")
   *   .where(({ users }) => users.email.endsWith("@example.com", { insensitive: true }))
   *   .toSQL()
   * // SELECT "id" FROM "users" WHERE ("email" ILIKE $1 ESCAPE '\')
   * // params: ["%@example.com"]
   * ```
   */
  endsWith(
    this: Expression<string | null>,
    text: string,
    opts?: { insensitive?: boolean; negate?: boolean },
  ): Expression<boolean> {
    return likeOf(this.node, autoParam(`%${escapedText(text, "endsWith")}`), opts, LIKE_ESCAPE)
  }

  /**
   * `IN` a list of values or a one-column query. For a `tuple()` the list holds one array per row.
   *
   * @example
   * ```ts
   * db.selectFrom("users")
   *   .select("id")
   *   .where(({ users }) => users.age.in([30, 40]))
   *   .toSQL()
   * // SELECT "id" FROM "users" WHERE ("age" IN ($1, $2))
   * // params: [30, 40]
   * ```
   */
  in(
    values: readonly (T | null)[] | RowSource<Record<string, T>>,
    opts?: { negate?: boolean },
  ): Expression<boolean> {
    const negated = opts?.negate === true
    if (!Array.isArray(values)) {
      const query = (values as RowSource<unknown>).build()
      return boolean(frozen({ type: "in", expr: this.node, values: query, negated }))
    }
    let hasNull = false
    const params: ExpressionNode[] = []
    for (const v of values as readonly unknown[]) {
      if (v === null) hasNull = true
      else params.push(this.node.type === "tuple" ? rowNode(v) : autoParam(v))
    }
    Object.freeze(params)
    const inNode: ExpressionNode = frozen({ type: "in", expr: this.node, values: params, negated })
    if (!hasNull) return boolean(inNode)
    const nullCheck: ExpressionNode = frozen({ type: "is_null", expr: this.node, negated })
    return boolean(binary(negated ? "AND" : "OR", inNode, nullCheck))
  }

  isNull(opts?: { negate?: boolean }): Expression<boolean> {
    return boolean(frozen({ type: "is_null", expr: this.node, negated: opts?.negate === true }))
  }

  isJson(opts?: {
    kind?: "value" | "scalar" | "array" | "object"
    negate?: boolean
  }): Expression<boolean> {
    return boolean(
      frozen({
        type: "is_json",
        expr: this.node,
        kind: opts?.kind,
        negated: opts?.negate === true,
      }),
    )
  }

  between(
    low: NonNullOperand<T>,
    high: NonNullOperand<T>,
    opts?: { negate?: boolean; symmetric?: boolean },
  ): Expression<boolean> {
    return boolean(
      frozen({
        type: "between",
        expr: this.node,
        low: operandNode(low, "between"),
        high: operandNode(high, "between"),
        negated: opts?.negate === true,
        symmetric: opts?.symmetric === true,
      }),
    )
  }

  distinctFrom(
    value: T | null | ExpressionLike<T | null>,
    opts?: { negate?: boolean },
  ): Expression<boolean> {
    const op = opts?.negate === true ? "IS NOT DISTINCT FROM" : "IS DISTINCT FROM"
    const right = isBrandedExpression(value) ? value.node : autoParam(value)
    return boolean(binary(op, this.node, right))
  }

  cast<R>(dataType: string): Expression<R> {
    return new Expression<R>(frozen(rawCast(this.node, dataType)))
  }

  /**
   * Compares and sorts by a collation of the database. The name is an identifier, never user input:
   * one with other characters throws a `SecurityError`.
   *
   * @example
   * ```ts
   * db.selectFrom("users").select("name").orderBy(({ users }) => users.name.collate("C").asc())
   * // PostgreSQL: SELECT "name" FROM "users" ORDER BY "name" COLLATE "C" ASC
   *
   * db.selectFrom("users").select("id").where(({ users }) => users.name.collate("utf8mb4_bin").eq("Ann"))
   * // MySQL: SELECT `id` FROM `users` WHERE (`name` COLLATE utf8mb4_bin = ?)
   * ```
   */
  collate(this: Expression<string | null>, collation: string): Expression<T> {
    return new Expression<T>(frozen({ type: "collate", expr: this.node, collation }))
  }

  add(this: Expression<number | null>, other: NonNullOperand<number>): Expression<NumberResult<T>> {
    return new Expression(binary("+", this.node, operandNode(other, "add")))
  }

  sub(this: Expression<number | null>, other: NonNullOperand<number>): Expression<NumberResult<T>> {
    return new Expression(binary("-", this.node, operandNode(other, "sub")))
  }

  mul(this: Expression<number | null>, other: NonNullOperand<number>): Expression<NumberResult<T>> {
    return new Expression(binary("*", this.node, operandNode(other, "mul")))
  }

  div(this: Expression<number | null>, other: NonNullOperand<number>): Expression<NumberResult<T>> {
    return new Expression(binary("/", this.node, operandNode(other, "div")))
  }

  mod(this: Expression<number | null>, other: NonNullOperand<number>): Expression<NumberResult<T>> {
    return new Expression(binary("%", this.node, operandNode(other, "mod")))
  }

  neg(this: Expression<number | null>): Expression<NumberResult<T>> {
    return new Expression(
      frozen({ type: "unary_op", op: "-", operand: this.node, position: "prefix" }),
    )
  }

  and(
    this: Expression<boolean | null>,
    other: ExpressionLike<boolean | null>,
  ): Expression<boolean> {
    return boolean(binary("AND", this.node, expressionNode(other, ".and()")))
  }

  or(this: Expression<boolean | null>, other: ExpressionLike<boolean | null>): Expression<boolean> {
    return boolean(binary("OR", this.node, expressionNode(other, ".or()")))
  }

  not(this: Expression<boolean | null>): Expression<boolean> {
    return boolean(frozen(rawNot(this.node)))
  }

  /**
   * The JSON at a key, or at an index when the key is digits. SQL Server reads it with `OPENJSON`,
   * as a subquery, so there it cannot stand in GROUP BY, in an aggregate or in `returning()`.
   */
  at<K extends string>(key: K): Expression<JsonKey<T, K>> {
    return new Expression(
      frozen({ type: "json_access", expr: this.node, path: key, operator: "->" }),
    )
  }

  /** The same as {@link at}, as text: a string without its quotes, NULL for JSON null. */
  text<K extends string>(key: K): Expression<string | null> {
    return new Expression(
      frozen({ type: "json_access", expr: this.node, path: key, operator: "->>" }),
    )
  }

  /** The JSON at a dotted path: `#>` on PostgreSQL, `OPENJSON` on SQL Server. */
  atPath(path: string): Expression<unknown> {
    return new Expression(frozen({ type: "json_access", expr: this.node, path, operator: "#>" }))
  }

  /** The text at a dotted path: `#>>` on PostgreSQL, `OPENJSON` on SQL Server. */
  textPath(path: string): Expression<string | null> {
    return new Expression(frozen({ type: "json_access", expr: this.node, path, operator: "#>>" }))
  }

  asc(): OrderTerm<T> {
    return new OrderTerm<T>(this.node, "ASC")
  }

  desc(): OrderTerm<T> {
    return new OrderTerm<T>(this.node, "DESC")
  }

  as<A extends string>(alias: A): Aliased<T, A> {
    return new Aliased<T, A>(this.node, alias)
  }

  filter(condition: ExpressionLike<boolean | null>): Expression<T> {
    const fn = this.#aggregate("filter")
    return new Expression({ ...fn, filter: expressionNode(condition, ".filter()") })
  }

  orderBy(...terms: (OrderTerm<unknown> | ExpressionLike<unknown>)[]): Expression<T> {
    const fn = this.#aggregate("orderBy")
    return new Expression({ ...fn, orderBy: terms.map(orderNode) })
  }

  withinGroup(...terms: (OrderTerm<unknown> | ExpressionLike<unknown>)[]): Expression<T> {
    const fn = this.#aggregate("withinGroup")
    return new Expression({ ...fn, withinGroup: terms.map(orderNode) })
  }

  /**
   * Skips NULL rows in `lag`, `lead`, `firstValue`, `lastValue` and `nthValue`; call it before
   * `.over()`. PostgreSQL 19 and SQL Server 2022 have it, any other database throws.
   *
   * @example
   * ```ts
   * import { sumak } from "sumak"
   * import { lastValue, mssqlDialect } from "sumak/mssql"
   *
   * sumak({ dialect: mssqlDialect({ version: 2022 }), schema })
   *   .selectFrom("users")
   *   .select(({ users }) => ({ bio: lastValue(users.bio).ignoreNulls().over({ orderBy: [users.id.asc()] }) }))
   *   .toSQL()
   * // SELECT LAST_VALUE([bio]) IGNORE NULLS OVER (ORDER BY [id] ASC) AS [bio] FROM [users]
   * ```
   */
  ignoreNulls(): Expression<T> {
    const fn = this.#aggregate("ignoreNulls")
    if (!NULL_TREATMENT_FUNCTIONS.has(fn.name.toUpperCase())) {
      throw new InvalidExpressionError(
        `.ignoreNulls() applies to lag(), lead(), firstValue(), lastValue() and nthValue(); this is ${fn.name}().`,
      )
    }
    return new Expression({ ...fn, ignoreNulls: true })
  }

  over(spec: WindowSpec | string): Expression<T> {
    const fn = this.#aggregate("over")
    if (typeof spec === "string") {
      const named: WindowFunctionNode = {
        type: "window_function",
        fn,
        partitionBy: [],
        orderBy: [],
        windowName: spec,
      }
      return new Expression(named)
    }
    checkFrame(spec.frame)
    const node: WindowFunctionNode = {
      type: "window_function",
      fn,
      partitionBy: (spec.partitionBy ?? []).map((e) => expressionNode(e, "partitionBy")),
      orderBy: (spec.orderBy ?? []).map(orderNode),
      frame: spec.frame,
    }
    return new Expression(node)
  }

  #aggregate(method: string): FunctionCallNode {
    if (this.node.type !== "function_call") {
      throw new InvalidExpressionError(
        `.${method}() applies to a function call such as count() or sum(); this expression is a ${this.node.type}.`,
      )
    }
    return this.node
  }
}

Object.defineProperty(Expression.prototype, BRAND, { value: true })

function boolean(node: ExpressionNode): Expression<boolean> {
  return new Expression<boolean>(node)
}

export function orderNode(term: OrderTerm<unknown> | ExpressionLike<unknown>): OrderByNode {
  if (term instanceof OrderTerm) {
    return frozen({ expr: term.node, direction: term.direction, nulls: term.nulls })
  }
  return frozen({ expr: expressionNode(term, "orderBy"), direction: "ASC" })
}

/** A value that is an expression, by the brand and not by shape: request data may have a `node` key. */
export function isExpressionValue(value: unknown): value is ExpressionLike<unknown> {
  return isBrandedExpression(value)
}

/** The node of an argument that must be an expression; anything else, such as request data, throws. */
export function expressionNode(value: unknown, where: string): ExpressionNode {
  if (isBrandedExpression(value)) return value.node
  throw new InvalidArgumentError(
    `${where} expects an expression; got ${value === null ? "null" : typeof value}.`,
  )
}

export function assertOrderColumn(column: string): void {
  if (!/\s/.test(column)) return
  const words = column.split(/\s+/)
  throw new InvalidArgumentError(
    `orderBy(${quote(column)}) — column names may not contain spaces. ` +
      "Pass the direction as the second argument: " +
      `orderBy(${quote(words[0]!)}, ${quote(words[words.length - 1]?.toUpperCase() || "ASC")})`,
  )
}

/** Lift a branded expression (such as `count()`) into the class that has the methods. */
export function expr<T>(value: ExpressionLike<T>): Expression<T> {
  return value instanceof Expression ? value : new Expression<T>(expressionNode(value, "expr()"))
}

/** A value bound as a parameter. */
export function val<T extends string | number | boolean | Date | null>(value: T): Expression<T> {
  return new Expression<T>(autoParam(value))
}

export function column<T = unknown>(name: string, table?: string): Expression<T> {
  return new Expression<T>(frozen(rawCol(name, table)))
}

export function and(...predicates: readonly ExpressionLike<boolean | null>[]): Expression<boolean> {
  return fold("AND", true, predicates)
}

export function or(...predicates: readonly ExpressionLike<boolean | null>[]): Expression<boolean> {
  return fold("OR", false, predicates)
}

export function not(predicate: ExpressionLike<boolean | null>): Expression<boolean> {
  return boolean(frozen(rawNot(expressionNode(predicate, "not()"))))
}

function fold(
  op: "AND" | "OR",
  empty: boolean,
  predicates: readonly ExpressionLike<boolean | null>[],
): Expression<boolean> {
  if (predicates.length === 0) return boolean(frozen(rawLit(empty)))
  let node = expressionNode(predicates[0], op)
  for (let i = 1; i < predicates.length; i++)
    node = binary(op, node, expressionNode(predicates[i], op))
  return boolean(node)
}

export function exists(query: RowSource<unknown>): Expression<boolean> {
  return boolean(frozen(rawExists(query.build())))
}

export function notExists(query: RowSource<unknown>): Expression<boolean> {
  return boolean(frozen(rawExists(query.build(), true)))
}

export type SingleColumn<R> = [keyof R] extends [infer K]
  ? [K] extends [string]
    ? IsUnion<K> extends true
      ? never
      : R[K & keyof R]
    : never
  : never

type IsUnion<U, C = U> = U extends unknown ? ([C] extends [U] ? false : true) : never

/** A one-column SELECT used as a value. */
export function scalar<R>(query: RowSource<R>): Expression<SingleColumn<R> | null> {
  return new Expression(frozen({ type: "subquery", query: query.build() }))
}

export function withAlias(node: ExpressionNode, alias: string): ExpressionNode {
  if (
    node.type === "column_ref" ||
    node.type === "function_call" ||
    node.type === "json_access" ||
    node.type === "window_function"
  ) {
    return frozen({ ...node, alias })
  }
  return frozen({ type: "aliased_expr", expr: node, alias })
}
