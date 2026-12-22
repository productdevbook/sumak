import { param as rawParam } from "../ast/expression.ts"
import { unnest as unnestNode } from "../ast/function-nodes.ts"
import type { ExpressionNode, JsonElementType, TableFunctionNode } from "../ast/nodes.ts"
import { InvalidArgumentError } from "../errors.ts"
import { Bound } from "../utils/bind.ts"
import { isInt32 } from "../utils/integer.ts"
import { echo } from "../utils/quote.ts"
import { DerivedTable } from "./derived-table.ts"
import { Aliased, Expression, isExpressionValue } from "./expression.ts"
import type { ExpressionLike } from "./expression.ts"

type Shape = Pick<TableFunctionNode, "fn" | "args" | "element" | "ordinality">

function source<A extends string, R>(
  shape: Shape,
  alias: A,
  columns: readonly string[],
): DerivedTable<A, R> {
  return new DerivedTable<A, R>(alias, {
    type: "table_function",
    ...shape,
    args: [...shape.args],
    alias,
    columns: [...columns],
  })
}

function checkColumns(columns: readonly unknown[], count: number, call: string): void {
  if (
    !Array.isArray(columns) ||
    columns.length !== count ||
    columns.some((c) => typeof c !== "string" || c === "") ||
    new Set(columns).size !== count
  ) {
    throw new InvalidArgumentError(
      `${call} takes ${count === 1 ? "one column name" : `${count} different column names`}`,
    )
  }
}

/** A function that returns a set of values: a value in a select list, or a table with one column. */
export class SetExpression<T> extends Expression<T> {
  readonly #shape: Shape

  /** @internal use `generateSeries()` or `unnest()` */
  constructor(node: ExpressionNode, shape: Shape) {
    super(node)
    this.#shape = shape
  }

  /** Names the value in a select list. With a column name it is a table for FROM and the joins. */
  override as<A extends string>(alias: A): Aliased<T, A>
  override as<A extends string, C extends string>(
    alias: A,
    columns: readonly [C],
  ): DerivedTable<A, { [K in C]: T }>
  override as(alias: string, columns?: readonly string[]): never {
    if (columns === undefined) return new Aliased(this.node, alias) as never
    checkColumns(columns, 1, ".as(alias, [column])")
    return source(this.#shape, alias, columns) as never
  }
}

/** A set function whose rows are numbered: `WITH ORDINALITY`. */
export class OrdinalitySource<T> {
  readonly #shape: Shape

  /** @internal use `unnest().withOrdinality()` */
  constructor(shape: Shape) {
    this.#shape = shape
  }

  /** Names the table, its value column and its position column. Positions start at 1. */
  as<A extends string, V extends string, N extends string>(
    alias: A,
    columns: readonly [value: V, position: N],
  ): DerivedTable<A, { [K in V]: T } & { [K in N]: number }> {
    checkColumns(columns, 2, ".withOrdinality().as(alias, [value, position])")
    return source(this.#shape, alias, columns)
  }
}

/** The elements of an array: what `unnest()` returns. */
export class UnnestExpression<T> extends SetExpression<T> {
  readonly #args: ExpressionNode[]

  /** @internal use `unnest()` */
  constructor(array: ExpressionNode) {
    super(unnestNode(array), { fn: "unnest", args: [array] })
    this.#args = [array]
  }

  /**
   * Adds the position of each element. PostgreSQL only.
   *
   * @example
   * ```ts
   * import { unnest } from "sumak/pg"
   *
   * db.selectFrom(unnest(["a", "b"]).withOrdinality().as("t", ["value", "position"]))
   *   .select("value", "position")
   *   .toSQL()
   * // SELECT "value", "position" FROM unnest(CAST($1 AS text[])) WITH ORDINALITY AS
   * //   "t"("value", "position")
   * // params: [["a", "b"]]
   * ```
   */
  withOrdinality(): OrdinalitySource<T> {
    return new OrdinalitySource<T>({ fn: "unnest", args: this.#args, ordinality: true })
  }
}

/** A function that returns rows with fixed column names. */
export class TableFunction<R> {
  readonly #shape: Shape
  readonly #columns: readonly string[]

  /** @internal use `jsonElements()`, `jsonEntries()` or `stringSplit()` */
  constructor(shape: Shape, columns: readonly string[]) {
    this.#shape = shape
    this.#columns = columns
  }

  /** Names the table, for FROM and the joins. */
  as<A extends string>(alias: A): DerivedTable<A, R> {
    return source(this.#shape, alias, this.#columns)
  }
}

type NumberArg = number | ExpressionLike<number | null>

function bound(value: NumberArg, name: string): ExpressionNode {
  if (isExpressionValue(value)) return value.node
  if (!Number.isSafeInteger(value)) {
    throw new InvalidArgumentError(`generateSeries() ${name} is a whole number, got ${echo(value)}`)
  }
  return Object.freeze(rawParam(0, value))
}

/**
 * The whole numbers from `start` to `stop`, both included. No row when `start` is after `stop`,
 * unless `step` is negative. PostgreSQL, and SQL Server 2022 as a source.
 *
 * @example
 * ```ts
 * import { generateSeries } from "sumak/pg"
 *
 * db.selectFrom(generateSeries(1, 10).as("d", ["n"])).select("n").toSQL()
 * // SELECT "n" FROM generate_series(CAST($1 AS int4), CAST($2 AS int4)) AS "d"("n")
 * // params: [1, 10]
 * ```
 */
export function generateSeries(
  start: NumberArg,
  stop: NumberArg,
  step?: NumberArg,
): SetExpression<number> {
  if (step === 0) throw new InvalidArgumentError("generateSeries() step cannot be 0")
  const args = [bound(start, "start"), bound(stop, "stop")]
  if (step !== undefined) args.push(bound(step, "step"))
  const type = args.every((a) => a.type !== "param" || isInt32(a.value)) ? "int4" : "int8"
  const call: ExpressionNode = Object.freeze({
    type: "function_call",
    name: "generate_series",
    args: args.map((a): ExpressionNode =>
      a.type === "param" ? Object.freeze({ type: "cast", expr: a, dataType: type }) : a,
    ),
  })
  return new SetExpression<number>(call, { fn: "generate_series", args })
}

type ElementOf<V> = unknown extends V
  ? unknown
  : NonNullable<V> extends readonly (infer E)[]
    ? E
    : unknown
type EntryOf<V> = unknown extends V
  ? unknown
  : NonNullable<V> extends readonly unknown[]
    ? unknown
    : NonNullable<V> extends object
      ? NonNullable<V>[keyof NonNullable<V>]
      : unknown
type NullOf<E> = null extends E ? null : never

/** The value type of `jsonElements()`. An element whose type is not known can be null. */
export type JsonElement<V, T extends JsonElementType> = T extends "json"
  ? ElementOf<V>
  : (T extends "text" ? string : number) | NullOf<ElementOf<V>>

type JsonArg = ExpressionLike<unknown> | readonly unknown[]
type JsonValueOf<X> = X extends ExpressionLike<infer V> ? V : X

const ELEMENT_TYPES: readonly JsonElementType[] = ["integer", "number", "text", "json"]

function jsonNode(value: unknown): ExpressionNode {
  if (isExpressionValue(value)) return value.node
  return Object.freeze(rawParam(0, new Bound("json", value)))
}

/**
 * The elements of a JSON array as rows with one column, `value`. `type` says what the elements are;
 * `"json"` returns each one parsed. An `"integer"` is a 32-bit integer. Correlate it with a table to
 * its left in a lateral join.
 *
 * @example
 * ```ts
 * import { jsonElements } from "sumak/pg"
 *
 * db.selectFrom(jsonElements([3, 5], { type: "integer" }).as("e")).select("value").toSQL()
 * // SELECT CAST("value" AS int4) AS "value" FROM jsonb_array_elements_text(CAST($1 AS
 * //   jsonb)) AS "e"("value")
 * // params: ["[3,5]"]
 * ```
 */
export function jsonElements<X extends JsonArg, T extends JsonElementType>(
  json: X,
  options: { readonly type: T },
): TableFunction<{ value: JsonElement<JsonValueOf<X>, T> }> {
  const type: unknown = (options as { type?: unknown } | undefined)?.type
  if (!ELEMENT_TYPES.includes(type as JsonElementType)) {
    throw new InvalidArgumentError(
      `jsonElements() needs a type: ${ELEMENT_TYPES.map((t) => `"${t}"`).join(", ")}`,
    )
  }
  return new TableFunction(
    { fn: "json_elements", args: [jsonNode(json)], element: type as JsonElementType },
    ["value"],
  )
}

/**
 * The members of a JSON object as rows with two columns, `key` and `value`; the value comes back
 * parsed. PostgreSQL, SQLite and SQL Server.
 *
 * @example
 * ```ts
 * import { jsonEntries } from "sumak/pg"
 *
 * db.selectFrom(jsonEntries({ a: 1 }).as("e")).select("key", "value").toSQL()
 * // SELECT "key", "value" FROM jsonb_each(CAST($1 AS jsonb)) AS "e"("key", "value")
 * // params: ['{"a":1}']
 * ```
 */
export function jsonEntries<X extends ExpressionLike<unknown> | Readonly<Record<string, unknown>>>(
  json: X,
): TableFunction<{ key: string; value: EntryOf<JsonValueOf<X>> }> {
  return new TableFunction({ fn: "json_entries", args: [jsonNode(json)] }, ["key", "value"])
}

/**
 * The parts of a text between separators as rows with one column, `value`. PostgreSQL and SQL
 * Server; SQL Server takes a separator of one character and does not keep the order. An empty text
 * is no row on PostgreSQL and one empty row on SQL Server.
 *
 * @example
 * ```ts
 * import { stringSplit } from "sumak/pg"
 *
 * db.selectFrom(stringSplit("a,b", ",").as("s")).select("value").toSQL()
 * // SELECT "value" FROM string_to_table($1, $2) AS "s"("value")
 * // params: ["a,b", ","]
 * ```
 */
export function stringSplit(
  text: string | ExpressionLike<string | null>,
  separator: string,
): TableFunction<{ value: string }> {
  if (typeof separator !== "string" || separator === "") {
    throw new InvalidArgumentError("stringSplit() takes a separator that is not empty")
  }
  const first = isExpressionValue(text) ? text.node : Object.freeze(rawParam(0, text))
  return new TableFunction(
    { fn: "string_split", args: [first, Object.freeze(rawParam(0, separator))] },
    ["value"],
  )
}
