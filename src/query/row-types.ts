import type { Problem } from "../schema/schema-types.ts"

/**
 * The row type of a query: anything with `.many()`, and a query named with `.as()`. Any other type,
 * a write without `returning()` included, gives a type no value fits.
 *
 * ```ts
 * import type { InferRow } from "sumak"
 *
 * const active = db.selectFrom("users").select("id", "name")
 * type ActiveUser = InferRow<typeof active>
 * // = { id: number, name: string }
 * ```
 */
export type InferRow<Q> = Q extends { many(...args: any): Promise<(infer R)[]> }
  ? Rows<R>
  : Q extends { readonly __row: infer R }
    ? Rows<R>
    : NotAQuery

type Rows<R> = [R] extends [never] ? NotAQuery : R

type NotAQuery =
  Problem<"InferRow needs a query that returns rows: a select, a write with returning(), a raw statement or a compiled query">

/** What `$narrowType<T>()` accepts for the keys it names: a type that fits the one the row has now. */
export type Narrowing<O, T> = { [K in keyof T]: K extends keyof O ? O[K] : never }

export type Narrowed<O, T> = { [K in keyof O]: K extends keyof T ? T[K] : O[K] }

export type NotNullRow<O, K extends keyof O> = {
  [P in keyof O]: P extends K ? Exclude<O[P], null> : O[P]
}
