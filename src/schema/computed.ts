import type { ExpressionNode } from "../ast/nodes.ts"
import { InvalidSchemaError } from "../errors.ts"
import type { ExpressionLike } from "../query/expression.ts"
import { Expression, isExpressionValue } from "../query/expression.ts"
import { scopeSources } from "../query/known-columns.ts"
import { tableProxies } from "../query/scope.ts"
import type { Cols } from "../query/scope.ts"
import type { TableAlias } from "../query/select.ts"
import { echo } from "../utils/quote.ts"
import { parseTableRef } from "../utils/table-ref.ts"
import { computedOf } from "./computed-map.ts"
import type { ComputedFields } from "./computed-map.ts"
import { extendSchema } from "./define-schema.ts"
import type { AnySchema, Schema } from "./define-schema.ts"
import { relationsOf } from "./relations.ts"
import type { DbOf, TablesConfig } from "./schema-types.ts"
import type { Computed, SelectRow } from "./types.ts"

/** What `withComputed()` takes: per table, a callback that returns the fields as expressions. */
export type ComputedInput<T extends TablesConfig, C> = {
  readonly [K in keyof T & string]?: (tables: {
    readonly [A in TableAlias<K>]: Cols<SelectRow<DbOf<T> & C, K>>
  }) => Readonly<Record<string, ExpressionLike<unknown>>>
}

type FieldsOf<R> = {
  readonly [N in keyof R]: Computed<R[N] extends { readonly __type: infer V } ? V : never>
}

/** The fields of a `withComputed()` call by table, each marked as computed. */
export type ComputedOf<Def> = {
  readonly [K in keyof Def]: Def[K] extends (...args: any) => infer R ? FieldsOf<R> : never
}

/**
 * Adds computed fields to the tables of a schema: a name for an expression over the columns of one
 * table. A SELECT reads one like a column, in `select()`, `where()`, `orderBy()` and every
 * callback, and the statement holds its expression. The database knows nothing of them: a migration
 * does not see them, `selectAll()` leaves them out, and no write takes one. For a value the database
 * stores, use `.generatedAlwaysAs()` on a column.
 *
 * A second call can use the fields of the first. Call it before `.views()` when a view reads one.
 *
 * ```ts
 * import { defineSchema, serial, sql, sumak, text, withComputed } from "sumak"
 * import { pgDialect } from "sumak/pg"
 *
 * const schema = withComputed(
 *   defineSchema({
 *     tables: {
 *       users: { id: serial().primaryKey(), first: text().notNull(), last: text().notNull() },
 *     },
 *   }),
 *   { users: ({ users }) => ({ fullName: sql<string>`${users.first} || ' ' || ${users.last}` }) },
 * )
 *
 * const db = sumak({ dialect: pgDialect(), schema })
 * db.selectFrom("users").select("id", "fullName").orderBy("fullName").toSQL()
 * // SELECT "id", ("users"."first" || ' ' || "users"."last") AS "fullName" FROM "users"
 * //   ORDER BY "fullName" ASC
 * db.selectFrom("users").select("id").where(({ users }) => users.fullName.eq("Ada Lovelace")).toSQL()
 * // SELECT "id" FROM "users" WHERE (("users"."first" || ' ' || "users"."last") = $1)
 * // params: ["Ada Lovelace"]
 * ```
 */
export function withComputed<
  T extends TablesConfig,
  V,
  F,
  R,
  Rel,
  C,
  Def extends ComputedInput<T, C>,
>(schema: Schema<T, V, F, R, Rel, C>, computed: Def): Schema<T, V, F, R, Rel, C & ComputedOf<Def>> {
  const known = new Map(computedOf(schema))
  for (const [table, define] of Object.entries(computed as Record<string, unknown>)) {
    if (define === undefined) continue
    known.set(table, [...(known.get(table) ?? []), fieldsOf(schema, table, define)])
  }
  return extendSchema(schema, { computed: known }) as unknown as Schema<
    T,
    V,
    F,
    R,
    Rel,
    C & ComputedOf<Def>
  >
}

/** A template stands between operators its author did not write: `a + b` times two is `(a + b) * 2`. */
function operand(node: ExpressionNode): ExpressionNode {
  return node.type === "raw" ? Object.freeze({ ...node, sql: `(${node.sql})` }) : node
}

function fieldsOf(schema: AnySchema, table: string, define: unknown): ComputedFields {
  if (!Object.hasOwn(schema.normalized, table)) {
    throw new InvalidSchemaError(`withComputed: ${echo(table)} is not a table of this schema`)
  }
  if (typeof define !== "function") {
    throw new InvalidSchemaError(
      `withComputed: ${echo(table)} takes a callback that returns an object of expressions`,
    )
  }
  const ref = parseTableRef(table)
  const fields: unknown = define(tableProxies(scopeSources([ref], schema, [])))
  if (typeof fields !== "object" || fields === null) {
    throw new InvalidSchemaError(
      `withComputed: the callback of ${echo(table)} must return an object of expressions: is a return missing?`,
    )
  }
  const names = Object.keys(fields)
  const { columns } = schema.normalized[table]!
  const relations = Object.hasOwn(relationsOf(schema), table) ? relationsOf(schema)[table]! : {}
  const taken = computedOf(schema)?.get(table) ?? []
  for (const name of names) {
    const where = `withComputed: "${table}.${name}"`
    if (Object.hasOwn(columns, name)) {
      throw new InvalidSchemaError(`${where} has the name of a column`)
    }
    if (Object.hasOwn(relations, name)) {
      throw new InvalidSchemaError(`${where} has the name of a relation`)
    }
    if (taken.some((f) => f.names.includes(name))) {
      throw new InvalidSchemaError(`${where} is defined twice`)
    }
    if (!isExpressionValue((fields as Record<string, unknown>)[name])) {
      throw new InvalidSchemaError(`${where} is not an expression`)
    }
  }
  return Object.freeze({
    names: Object.freeze(names),
    field: (name: string, row: object) => {
      const { node } = (define({ [ref.name]: row }) as Record<string, ExpressionLike<unknown>>)[
        name
      ]!
      return new Expression<unknown>(operand(node))
    },
  })
}
