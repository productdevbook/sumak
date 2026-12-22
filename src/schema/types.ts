/**
 * Three-phase column type: Select, Insert, Update.
 *
 * S = type returned on SELECT
 * I = type accepted on INSERT
 * U = type accepted on UPDATE
 */
export interface ColumnType<S, I = S, U = I> {
  readonly __select: S
  readonly __insert: I
  readonly __update: U
}

/** DB generates this value (autoincrement, default). Optional on INSERT/UPDATE. */
export type Generated<T> = ColumnType<T, T | undefined, T | undefined>

/** DB always generates (identity always). Never provided by user. */
export type GeneratedAlways<T> = ColumnType<T, never, never>

/**
 * Extract the SELECT type from a column.
 * Works with both ColumnType and ColumnBuilder (both declare __select).
 */
export type SelectType<C> = C extends { readonly __select: infer S } ? S : C

/** Extract the INSERT type from a column. */
export type InsertType<C> = C extends { readonly __insert: infer I } ? I : C

/** Extract the UPDATE type from a column. */
export type UpdateType<C> = C extends { readonly __update: infer U } ? U : C

declare const COMPUTED: unique symbol

/**
 * A field of `withComputed()` in a row a query reads: an expression of type `T` and not a column, so
 * `selectAll()` leaves it out and no write takes it.
 */
export interface Computed<T> {
  readonly [COMPUTED]: T
}

/** The value type of a field: `T` for a computed `T`, any other type as it is. */
export type Plain<T> = T extends Computed<infer V> ? V : T

/** Make all properties nullable. */
export type Nullable<T> = { [K in keyof T]: T[K] | null }

/**
 * Select row type for a table. Cached alias — tsgo instantiation cache
 * deduplicates across selectFrom, join, returning.
 */
export type SelectRow<DB, TB extends keyof DB> = {
  [K in keyof DB[TB]]: SelectType<DB[TB][K]>
}

/**
 * Infer a SELECT row type from a column map.
 *
 * ```ts
 * import { serial, text } from "sumak"
 * import type { InferSelectModel } from "sumak"
 *
 * const tables = { users: { id: serial(), name: text().notNull() } }
 * type User = InferSelectModel<typeof tables.users>
 * // = { id: number, name: string }
 * ```
 */
export type InferSelectModel<T> = {
  [K in keyof T]: SelectType<T[K]>
}

/**
 * Infer an INSERT row type from a column map.
 * Required columns: non-nullable without default.
 * Optional columns: nullable or has a default. Generated-always columns are left out.
 *
 * ```ts
 * import { serial, text } from "sumak"
 * import type { InferInsertModel } from "sumak"
 *
 * const tables = { users: { id: serial(), name: text().notNull() } }
 * type NewUser = InferInsertModel<typeof tables.users>
 * // = { id?: number, name: string }
 * ```
 */
export type InferInsertModel<T> = {
  [K in keyof T as IsRequired<T[K]> extends true ? K : never]: Writable<InsertType<T[K]>>
} & {
  [K in keyof T as IsOptional<T[K]> extends true ? K : never]?: Writable<InsertType<T[K]>>
}

/**
 * A value a write accepts: the column's own type, or an expression standing in
 * for it.
 *
 * The expression form is how a value with nothing to bind reaches a write —
 * `NEW.name` inside a trigger function, a declared plpgsql variable — where a
 * parameter placeholder would name the wrong thing.
 */
export type Writable<T> = T | import("../ast/typed-expression.ts").Expression<T>

/**
 * Infer an UPDATE row type. Every column becomes optional; generated-always columns are left out.
 *
 * ```ts
 * import { serial, text } from "sumak"
 * import type { InferUpdateModel } from "sumak"
 *
 * const tables = { users: { id: serial(), name: text().notNull() } }
 * type UserUpdate = InferUpdateModel<typeof tables.users>
 * // = { id?: number, name?: string }
 * ```
 */
export type InferUpdateModel<T> = {
  [K in keyof T as [UpdateType<T[K]>] extends [never] ? never : K]?: Writable<UpdateType<T[K]>>
}

/**
 * A column is required on INSERT if its InsertType does NOT include undefined or never.
 */
type IsRequired<C> = [InsertType<C>] extends [never]
  ? false
  : undefined extends InsertType<C>
    ? false
    : true

type IsOptional<C> = [InsertType<C>] extends [never]
  ? false
  : undefined extends InsertType<C>
    ? true
    : false
