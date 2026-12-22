import { EmptyQueryError, InvalidArgumentError } from "../errors.ts"
import { quote } from "../utils/quote.ts"
import { and, column } from "./expression.ts"
import type { Expression } from "./expression.ts"
import type { ScopeSource } from "./known-columns.ts"
import { assertColumnNames } from "./known-columns.ts"

/** What `whereEq()` takes: columns of one table, each with a value of its type or `null`. */
export type Equalities<R> = { readonly [K in keyof R]?: R[K] | null }

/** The condition `whereEq()` adds: an equality per key, or `IS NULL` for `null`. */
export function equalities(values: unknown, source: ScopeSource): Expression<boolean> {
  if (typeof values !== "object" || values === null || Array.isArray(values)) {
    throw new InvalidArgumentError("whereEq() takes an object of column values.")
  }
  const entries = Object.entries(values)
  if (entries.length === 0) {
    throw new EmptyQueryError(
      "whereEq() needs at least one column: an empty object would filter nothing.",
    )
  }
  assertColumnNames(
    entries.map(([name]) => name),
    [source],
  )
  return and(
    ...entries.map(([name, value]) => {
      if (value === undefined) {
        throw new InvalidArgumentError(
          `whereEq: ${quote(name)} is undefined; omit the key or pass null`,
        )
      }
      const own = column<unknown>(name, source.alias)
      return value === null ? own.isNull() : own.eq(value as {})
    }),
  )
}
