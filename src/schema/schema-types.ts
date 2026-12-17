import type { ColumnBuilder } from "./column.ts"
import type { AnySchema } from "./define-schema.ts"
import type { TableDefinition } from "./table.ts"

/** A table entry of a schema: a columns map, or a `defineTable()` when the table needs composite keys, CHECKs or named foreign keys. */
export type TableInput =
  | Record<string, ColumnBuilder<any, any, any>>
  | TableDefinition<string, Record<string, ColumnBuilder<any, any, any>>>

export type TablesConfig = Record<string, TableInput>

/** The columns map of a table entry: a raw map, or the `columns` of a `defineTable()`. */
export type TableColumns<T> =
  T extends TableDefinition<any, infer Cols, any>
    ? Cols
    : T extends Record<string, ColumnBuilder<any, any, any>>
      ? T
      : never

/** The tables of a schema as the query types see them: name -> columns map. */
export type DbOf<T extends TablesConfig> = { [K in keyof T]: TableColumns<T[K]> }

/** A type no value fits. Its keys carry the message the compiler prints. */
export type Problem<Message extends string> = { readonly [M in Message]: never }

type ColumnReference<C> = C extends { readonly __ref: (ref: infer R) => void } ? R : never

type TableReferences<E> =
  | { [K in keyof TableColumns<E>]: ColumnReference<TableColumns<E>[K]> }[keyof TableColumns<E>]
  | (E extends TableDefinition<any, any, infer Refs> ? (string extends Refs ? never : Refs) : never)

type AllReferences<T> = { [K in keyof T]: TableReferences<T[K]> }[keyof T]

type ValidReferences<T> = {
  [K in keyof T & string]: `${K}.${keyof TableColumns<T[K]> & string}`
}[keyof T & string]

/**
 * `unknown` when every foreign key points at a table and column of this schema; otherwise a type
 * no value fits, so `references("no_table", "id")` does not compile. A reference written on a
 * column before `.notNull()` or `.primaryKey()` is checked too: those keep it.
 */
export type CheckReferences<T> = string extends keyof T
  ? unknown
  : [Exclude<AllReferences<T>, ValidReferences<T>>] extends [never]
    ? unknown
    : Problem<`references "${Exclude<AllReferences<T>, ValidReferences<T>> & string}" which is not a table.column of this schema`>

/** Names of the tables: the ones insert, update and delete accept. */
export type TableNames<S extends AnySchema> = keyof S["__db"] & string

/** Names of the views: readable like a table, never written. */
export type ViewNames<S extends AnySchema> = keyof S["__views"] & string

/** Everything a SELECT may read: tables and views. This is the `D` of `QueryRoot<D>`. */
export type ReadableDb<S extends AnySchema> = S["__db"] & S["__views"]

/** Everything a write may target: the tables, never the views. */
export type WritableDb<S extends AnySchema> = S["__db"]

/** Names of the functions, as the keys they were given in `.functions()`. */
export type FunctionNames<S extends AnySchema> = keyof S["__fns"] & string
