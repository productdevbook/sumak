import { InvalidArgumentError } from "../errors.ts"
import { quote } from "../utils/quote.ts"
import { col as rawCol } from "./expression.ts"
import type { ExpressionNode } from "./nodes.ts"

/**
 * Runtime brand used by `isExpression()` to distinguish
 * `{ node: ExpressionNode }` expression wrappers from arbitrary user
 * objects (e.g. a JSON column value that happens to have a `.node` key).
 *
 * The symbol is NOT exported — external code cannot forge this brand.
 */
const EXPRESSION_BRAND: unique symbol = Symbol("sumak.expression")

/**
 * Type-safe expression wrapper. The T parameter tracks the expression's
 * output type at compile time. At runtime, this is an `{ node }` object
 * with a hidden brand symbol for reliable `isExpression()` detection.
 *
 * The `__type` field is a phantom — it never exists at runtime.
 */
export interface Expression<T> {
  readonly __type: T
  readonly node: ExpressionNode
  readonly [EXPRESSION_BRAND]?: true
}

/**
 * Wrap a raw AST node as a typed, branded Expression. Exported so other
 * internal builders (`query/expression.ts`, etc.) can produce Expressions that pass the
 * `isExpression()` runtime check.
 *
 * @internal
 */
export function brandExpression<T>(node: ExpressionNode): Expression<T> {
  return { node, [EXPRESSION_BRAND]: true } as Expression<T>
}

function expr<T>(node: ExpressionNode): Expression<T> {
  return brandExpression<T>(node)
}

/**
 * Runtime check — does this value look like an Expression?
 *
 * Used by APIs that accept `T | Expression<T>` (e.g. `.set({ col: val })`
 * where `val` may be a plain JavaScript value OR an expression) to branch
 * safely. Uses a hidden Symbol brand so it cannot be confused with user
 * objects that happen to have a `.node` property.
 *
 * @internal
 */
export function isExpression(value: unknown): value is Expression<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as any)[EXPRESSION_BRAND] === true &&
    typeof (value as any).node === "object"
  )
}

/**
 * Unwrap an Expression to its underlying AST node
 *
 * @internal
 */
export function unwrap<T>(e: Expression<T>): ExpressionNode {
  return e.node
}

/**
 * Runtime guard used by typed-builder `.where()` / `.orWhere()` /
 * `.having()`. Accepts a value that *should* be an `Expression<boolean>`
 * — the result of either a callback invocation or a direct expression
 * argument — and returns its AST node. Throws a TypeError with a hint
 * when the value is a primitive (string / number / boolean / null /
 * undefined) instead of an expression wrapper.
 *
 * Why this exists: TypeScript types are erased at runtime, so calling
 * `.where("id", "=", 42)` (kysely-style) passes `"id"` as the first
 * argument and silently drops the comparison. The underlying builder
 * stored `undefined` as the predicate and the printer omitted the
 * WHERE clause entirely — a silent bug that turns row-scoped DELETEs
 * into table-wide DELETEs. This guard turns that into a loud failure.
 *
 * The check is the brand, not the shape: request data that looks like an
 * expression must not become a predicate.
 *
 * @internal
 */
export function unwrapPredicate(value: unknown, method: string): ExpressionNode {
  if (isExpression(value)) return value.node
  // Strip "()" or "(callback)" from method name so the example below
  // reads `.where(({ users }) => …)`, not `.where(()({ users }) => …)`.
  const bare = method.replace(/\([^)]*\)$/, "")
  const isCallbackContext = method.endsWith("(callback)")

  // Callback path + `undefined` is overwhelmingly "you forgot to
  // `return` from the arrow body" (or called something like
  // `users.id.foo(1)` that doesn't exist). Give that
  // explanation directly instead of reciting the generic shapes.
  if (isCallbackContext && value === undefined) {
    throw new InvalidArgumentError(
      `${method} — your callback returned undefined. ` +
        "Most likely either (a) the arrow body is missing a `return` " +
        "(e.g. `({ users }) => { users.id.eq(1) }` instead of `({ users }) => users.id.eq(1)`) " +
        "or (b) you called a method on a column proxy that returns " +
        "`void` (e.g. `users.id.set(1)` is not an Expression). " +
        `Expected example: ${bare}(({ users }) => users.id.eq(value))`,
    )
  }
  const got =
    typeof value === "string"
      ? `string ${quote(value)}`
      : typeof value === "number" || typeof value === "boolean"
        ? `${typeof value} (${String(value)})`
        : value === null
          ? "null"
          : value === undefined
            ? "undefined"
            : typeof value
  throw new InvalidArgumentError(
    `${method} expected an Expression<boolean> or a callback returning one. Got ${got}. ` +
      `Use the callback form: ${bare}(({ users }) => users.id.eq(value))`,
  )
}

/**
 * Reference a column — type-safe version
 *
 * @internal
 */
export function typedCol<T>(column: string, table?: string): Expression<T> {
  return expr<T>(rawCol(column, table))
}
