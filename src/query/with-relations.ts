import { InvalidQueryError } from "../errors.ts"
import type { Relation, RelationsConfig } from "../schema/relations.ts"
import type { Plain, SelectRow } from "../schema/types.ts"
import { quote } from "../utils/quote.ts"
import { column } from "./expression.ts"
import type { ExpressionLike, OrderTerm, RowSource } from "./expression.ts"
import { jsonArrayFrom, jsonObjectFrom } from "./json-from.ts"
import type { KnownColumns } from "./known-columns.ts"
import { tableProxies } from "./scope.ts"
import type { Cols, Merge, Stored } from "./scope.ts"

declare const RELATIONS: unique symbol

/**
 * The relations of the schema, carried by the tables a query root reads.
 *
 * ```ts
 * import type { ReadableDb, Schema, SchemaRelations } from "sumak"
 *
 * type Source<S extends Schema> = ReadableDb<S> & SchemaRelations<S["__relations"]>
 * ```
 */
export interface SchemaRelations<Rel> {
  readonly [RELATIONS]: Rel
}

/** The table in FROM of a query: `T` of the tables and relations `D`. */
export interface FromTable<D, T> {
  readonly __source: D
  readonly __table: T
}

type RelationsFrom<D, T> = [T] extends [never]
  ? {}
  : D extends { readonly [RELATIONS]: infer Rel }
    ? T extends keyof Rel
      ? Rel[T]
      : {}
    : {}

type TargetOf<R> = R extends Relation<any, infer T, any> ? T : never

type TargetRow<D, R> = TargetOf<R> extends infer T extends keyof D ? SelectRow<D, T> : never

type Ordering = OrderTerm<unknown> | ExpressionLike<unknown>

interface RelationOptions<D, R, N extends string> {
  /** The columns to read. Default: every column. */
  readonly select?: readonly (keyof TargetRow<D, R> & string)[]
  readonly where?: (tables: {
    readonly [K in N]: Cols<TargetRow<D, R>>
  }) => ExpressionLike<boolean | null>
  readonly with?: RelationInput<D, TargetOf<R>>
}

interface OneRelation<D, R, N extends string> extends RelationOptions<D, R, N> {
  readonly orderBy?: never
  readonly limit?: never
}

interface ManyRelation<D, R, N extends string> extends RelationOptions<D, R, N> {
  readonly orderBy?: (tables: {
    readonly [K in N]: Cols<TargetRow<D, R>>
  }) => Ordering | Ordering[]
  /** The most rows for each parent row. */
  readonly limit?: number
}

/** What the relation form of `.with()` takes on a query of the table `T`. */
export type RelationInput<D, T> = {
  readonly [N in keyof RelationsFrom<D, T> & string]?:
    | true
    | (RelationsFrom<D, T>[N] extends Relation<"one", any, any>
        ? OneRelation<D, RelationsFrom<D, T>[N], N>
        : ManyRelation<D, RelationsFrom<D, T>[N], N>)
}

const OPTIONS = ["select", "where", "orderBy", "limit", "with"] as const

type UnknownOption<N extends string, K> = K extends string
  ? `"${K}" is not an option of the relation "${N}"`
  : never

type InputProblem<D, T, W> = {
  [N in keyof W & string]: N extends keyof RelationsFrom<D, T>
    ? W[N] extends true
      ? never
      : | UnknownOption<N, Exclude<keyof W[N], (typeof OPTIONS)[number]>>
        | (W[N] extends { readonly with: infer I }
            ? InputProblem<D, TargetOf<RelationsFrom<D, T>[N]>, I>
            : never)
    : `"${N}" is not a relation of "${T & string}"`
}[keyof W & string]

/** Why `W` cannot be read with a query of `T` that already selects `O`; `never` when it can. */
export type RelationProblem<D, T, O, W> = [keyof W & keyof O] extends [never]
  ? InputProblem<D, T, W>
  : `"${keyof W & keyof O & string}" is already selected`

type SelectedRow<Row, W> = W extends { readonly select: infer C extends readonly unknown[] }
  ? { [K in keyof Row as K extends C[number] ? K : never]: Plain<Row[K]> }
  : Stored<Row>

type NestedRow<D, R, W> = Merge<
  SelectedRow<TargetRow<D, R>, W>,
  W extends { readonly with: infer I } ? RelationFields<D, TargetOf<R>, I> : {}
>

/** The keys the relations of `W` add to a row. */
export type RelationFields<D, T, W> = {
  -readonly [N in keyof W]-?: N extends keyof RelationsFrom<D, T>
    ? RelationsFrom<D, T>[N] extends Relation<"one", any, any>
      ? NestedRow<D, RelationsFrom<D, T>[N], W[N]> | null
      : NestedRow<D, RelationsFrom<D, T>[N], W[N]>[]
    : never
}

/** The part of a SELECT builder the loader uses. */
interface Child extends RowSource<unknown> {
  select(...names: string[]): Child
  select(fields: Record<string, ExpressionLike<unknown>>): Child
  selectAll(): Child
  where(predicate: ExpressionLike<boolean | null>): Child
  orderBy(by: () => unknown): Child
  limit(n: number): Child
}

interface Parent {
  /** The key of its table in the schema. */
  readonly table: string
  readonly alias: string
  /** The aliases of the levels around the relation, the parent's own included. */
  readonly enclosing: readonly string[]
  readonly depth: number
}

interface Loader {
  readonly relations: RelationsConfig
  readonly selectFrom: (table: string, alias: string | undefined) => Child
  readonly columnsOf: (table: string) => KnownColumns
}

interface Options {
  readonly select?: readonly string[]
  readonly where?: (tables: unknown) => ExpressionLike<boolean | null>
  readonly orderBy?: (tables: unknown) => unknown
  readonly limit?: number
  readonly with?: unknown
}

function optionsOf(value: unknown, relation: Relation, name: string): Options {
  if (value === true) return {}
  if (value === null || typeof value !== "object") {
    throw new InvalidQueryError(`.with(): ${quote(name)} takes true or an object of options`)
  }
  for (const key of Object.keys(value)) {
    if (!(OPTIONS as readonly string[]).includes(key)) {
      throw new InvalidQueryError(
        `.with(): ${quote(key)} is not an option of the relation ${quote(name)}: use ${OPTIONS.join(", ")}`,
      )
    }
  }
  const options = value as Options
  if (relation.kind === "one" && (options.orderBy !== undefined || options.limit !== undefined)) {
    throw new InvalidQueryError(
      `.with(): ${quote(name)} is a one() relation: it has no orderBy and no limit`,
    )
  }
  return options
}

/** Compared without case: SQLite and MySQL do not tell such aliases apart. */
function childAlias(name: string, enclosing: readonly string[], depth: number): string {
  const used = new Set(enclosing.map((a) => a.toLowerCase()))
  let alias = name
  for (let n = depth; used.has(alias.toLowerCase()); n++) alias = `${name}_${n}`
  return alias
}

/**
 * The select list items the relation form of `.with()` stands for: `jsonArrayFrom()` and
 * `jsonObjectFrom()` over the related tables, each under its own alias so that a condition never
 * binds to the wrong level.
 */
export function relationFields(
  input: unknown,
  parent: Parent,
  loader: Loader,
): Record<string, ExpressionLike<unknown>> {
  if (input === null || typeof input !== "object") {
    throw new InvalidQueryError(".with() takes a name and a query, or an object of relations")
  }
  const known: Readonly<Record<string, Relation>> = Object.hasOwn(loader.relations, parent.table)
    ? loader.relations[parent.table]!
    : {}
  const fields: Record<string, ExpressionLike<unknown>> = {}
  for (const [name, value] of Object.entries(input)) {
    if (!Object.hasOwn(known, name)) {
      const names = Object.keys(known)
      throw new InvalidQueryError(
        `.with(): ${quote(name)} is not a relation of "${parent.table}"; it has ${names.length === 0 ? "none" : names.join(", ")}`,
      )
    }
    const relation = known[name]!
    const query = childQuery(name, relation, optionsOf(value, relation, name), parent, loader)
    fields[name] = relation.kind === "one" ? jsonObjectFrom(query) : jsonArrayFrom(query)
  }
  return fields
}

function childQuery(
  name: string,
  relation: Relation,
  options: Options,
  parent: Parent,
  loader: Loader,
): Child {
  const alias = childAlias(name, parent.enclosing, parent.depth)
  const bare = relation.table.slice(relation.table.indexOf(".") + 1)
  let query = loader.selectFrom(relation.table, alias === bare ? undefined : alias)
  query = options.select === undefined ? query.selectAll() : query.select(...options.select)
  relation.to.forEach((to, i) => {
    query = query.where(column(to, alias).eq(column(relation.from[i]!, parent.alias)))
  })
  const source = { alias, columns: loader.columnsOf(relation.table) }
  const scope = { [name]: (tableProxies([source]) as Record<string, unknown>)[alias] }
  if (options.where !== undefined) query = query.where(options.where(scope))
  if (options.orderBy !== undefined) {
    const { orderBy } = options
    query = query.orderBy(() => orderBy(scope))
  }
  if (options.limit !== undefined) query = query.limit(options.limit)
  if (options.with !== undefined) {
    const nested: Parent = {
      table: relation.table,
      alias,
      enclosing: [...parent.enclosing, alias],
      depth: parent.depth + 1,
    }
    query = query.select(relationFields(options.with, nested, loader))
  }
  return query
}
