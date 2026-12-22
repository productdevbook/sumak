import { InvalidSchemaError } from "../errors.ts"
import type { Problem } from "../problem.ts"
import type { TableColumns, TablesConfig } from "./schema-types.ts"
import type { NormalizedTable } from "./table.ts"

type ColumnKey<E> = keyof TableColumns<E> & string

/** The columns of the other side: one name for one name, a list of equal length for a list. */
type SameLength<F, C> = F extends readonly unknown[] ? { readonly [I in keyof F]: C } : C

/**
 * What `one()` and `many()` return: a value for `relations` of `defineSchema()`.
 *
 * ```ts
 * import type { Relation } from "sumak"
 *
 * const describe = (relation: Relation) =>
 *   `${relation.kind} ${relation.table} (${relation.to.join(", ")})`
 * ```
 */
export class Relation<
  K extends "one" | "many" = "one" | "many",
  T extends string = string,
  F = unknown,
> {
  declare readonly __from: F
  readonly kind: K
  readonly table: T
  readonly from: readonly string[]
  readonly to: readonly string[]

  /** @internal */
  constructor(kind: K, table: T, from: unknown, to: unknown) {
    const list = (side: unknown): readonly string[] =>
      Object.freeze(Array.isArray(side) ? [...side] : [side])
    this.kind = kind
    this.table = table
    this.from = list(from)
    this.to = list(to)
    Object.freeze(this)
  }
}

/** The callback argument of `relations` in `defineSchema()`. */
export interface RelationHelpers<T extends TablesConfig> {
  /**
   * At most one row of `table`: `to` is its primary key, a unique column or the columns of a unique
   * constraint. It reads as the row or `null`, also over a NOT NULL foreign key: the row can be
   * soft-deleted, or belong to another tenant.
   */
  one<N extends keyof T & string, const F extends string | readonly string[]>(
    table: N,
    on: { readonly from: F; readonly to: SameLength<F, ColumnKey<T[N]>> },
  ): Relation<"one", N, F>
  /** The rows of `table` whose `to` equals `from` of the source row. */
  many<N extends keyof T & string, const F extends string | readonly string[]>(
    table: N,
    on: { readonly from: F; readonly to: SameLength<F, ColumnKey<T[N]>> },
  ): Relation<"many", N, F>
}

export type RelationsConfig = Readonly<Record<string, Readonly<Record<string, Relation>>>>

type FromColumns<F> = F extends readonly (infer C)[] ? C : F

type CheckFrom<S extends string, E, R> =
  R extends Relation<any, any, infer F>
    ? [Exclude<FromColumns<F>, ColumnKey<E>>] extends [never]
      ? unknown
      : Problem<`"${Exclude<FromColumns<F>, ColumnKey<E>> & string}" is not a column of "${S}"`>
    : unknown

/** Refuses a source table the schema lacks, and a `from` that is not a column of the source. */
export type CheckRelations<T, Rel> = {
  readonly [S in keyof Rel]: S extends keyof T & string
    ? { readonly [N in keyof Rel[S]]: CheckFrom<S, T[S], Rel[S][N]> }
    : Problem<`"${S & string}" is not a table of this schema`>
}

export const relationHelpers: RelationHelpers<any> = Object.freeze({
  one: (table: string, on: { from: unknown; to: unknown }) =>
    new Relation("one", table, on.from, on.to),
  many: (table: string, on: { from: unknown; to: unknown }) =>
    new Relation("many", table, on.from, on.to),
}) as RelationHelpers<any>

const relationMaps = new WeakMap<object, RelationsConfig>()

export function keepRelations(schema: object, relations: RelationsConfig): void {
  relationMaps.set(schema, relations)
}

/** The relations of a schema by source table and name. */
export function relationsOf(schema: object): RelationsConfig {
  return relationMaps.get(schema) ?? {}
}

function uniqueKeys(table: NormalizedTable): (readonly string[])[] {
  const keys: (readonly string[])[] = []
  const single: string[] = []
  for (const [key, column] of Object.entries(table.columns)) {
    if (column._def.isPrimaryKey) single.push(key)
    if (column._def.isUnique) keys.push([key])
  }
  if (single.length > 0) keys.push(single)
  const { primaryKey, uniques } = table.constraints ?? {}
  for (const def of [...(primaryKey ? [primaryKey] : []), ...(uniques ?? [])]) {
    keys.push("columns" in def ? def.columns : def)
  }
  return keys
}

const sameColumns = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((c) => b.includes(c))

/** Checks and freezes the relations of a schema. */
export function checkedRelations(
  relations: unknown,
  tables: Readonly<Record<string, NormalizedTable>>,
): RelationsConfig {
  if (relations === null || typeof relations !== "object") {
    throw new InvalidSchemaError(
      "defineSchema: relations must return an object of tables: is a return missing?",
    )
  }
  const out: Record<string, Readonly<Record<string, Relation>>> = {}
  for (const [source, entries] of Object.entries(relations)) {
    if (!Object.hasOwn(tables, source)) {
      throw new InvalidSchemaError(`defineSchema: relations of "${source}", which is not in tables`)
    }
    for (const [name, relation] of Object.entries(entries as Record<string, unknown>)) {
      checkRelation(`relation "${source}.${name}"`, source, name, relation, tables)
    }
    out[source] = Object.freeze({ ...(entries as Record<string, Relation>) })
  }
  return Object.freeze(out)
}

function checkRelation(
  where: string,
  source: string,
  name: string,
  relation: unknown,
  tables: Readonly<Record<string, NormalizedTable>>,
): void {
  const fail = (reason: string): never => {
    throw new InvalidSchemaError(`defineSchema: ${where} ${reason}`)
  }
  if (!(relation instanceof Relation)) return fail("must be a one(...) or many(...) value")
  const own = tables[source]!
  if (Object.hasOwn(own.columns, name)) fail(`has the name of a column of "${source}"`)
  if (!Object.hasOwn(tables, relation.table)) {
    fail(`is to table "${relation.table}", which is not in tables`)
  }
  const target = tables[relation.table]!
  const { from, to } = relation
  if (from.length === 0 || from.length !== to.length) {
    fail(`needs from and to of the same length, at least one column each`)
  }
  for (const column of from) {
    if (!Object.hasOwn(own.columns, column)) {
      fail(`names column "${column}", which is not in "${source}"`)
    }
  }
  for (const column of to) {
    if (!Object.hasOwn(target.columns, column)) {
      fail(`names column "${column}", which is not in "${relation.table}"`)
    }
  }
  if (relation.kind === "one" && !uniqueKeys(target).some((key) => sameColumns(key, to))) {
    fail(
      `is one() to "${relation.table}" (${to.join(", ")}), which is not its primary key, a unique column or a unique constraint: use many()`,
    )
  }
}
