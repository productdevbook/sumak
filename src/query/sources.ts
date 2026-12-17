import { cast as rawCast, param as rawParam } from "../ast/expression.ts"
import type { GraphTableNode } from "../ast/graph-nodes.ts"
import type { ExpressionNode, ValuesClauseNode } from "../ast/nodes.ts"
import type { Expression as LegacyExpression } from "../ast/typed-expression.ts"
import { GraphTableBuilder, graphTable as legacyGraphTable } from "../builder/graph-table.ts"
import { InvalidExpressionError } from "../errors.ts"
import type { ExpressionLike } from "./expression.ts"
import { DerivedTable, GraphSource } from "./select.ts"

type ValueCell = string | number | boolean | Date | null

function cell(value: ValueCell): ExpressionNode {
  if (value === null) return Object.freeze({ type: "literal", value: null })
  return Object.freeze(rawParam(0, value))
}

/**
 * `(VALUES (...), (...)) AS alias(col, ...)` as a source. The columns are the keys of the rows;
 * every row has the same keys, and every value is bound as a parameter. PostgreSQL types a bound
 * VALUES cell as text: name the column in `cast` (`{ cast: { id: "integer" } }`) to compare it with
 * another type.
 */
export function values<A extends string, R extends Readonly<Record<string, ValueCell>>>(
  alias: A,
  rows: readonly [R, ...R[]],
  options?: { cast?: { readonly [K in keyof R]?: string } },
): DerivedTable<A, { [K in keyof R]: R[K] }> {
  const first = rows[0]
  if (first === undefined) throw new InvalidExpressionError("values() requires at least one row.")
  const columns = Object.keys(first)
  if (columns.length === 0) {
    throw new InvalidExpressionError("values() requires at least one column.")
  }
  const nodes = rows.map((row, i) => {
    const keys = Object.keys(row)
    if (keys.length !== columns.length || keys.some((k) => !columns.includes(k))) {
      throw new InvalidExpressionError(
        `values(): row ${i} has the columns [${keys.join(", ")}] but the first row has [${columns.join(", ")}].`,
      )
    }
    return columns.map((c) => {
      const node = cell(row[c] as ValueCell)
      const type = (options?.cast as Readonly<Record<string, string | undefined>> | undefined)?.[c]
      return type === undefined ? node : Object.freeze(rawCast(node, type))
    })
  })
  const node: ValuesClauseNode = {
    type: "values_clause",
    alias,
    columnAliases: columns,
    rows: nodes,
  }
  return new DerivedTable<A, { [K in keyof R]: R[K] }>(alias, node)
}

type GraphRow = Readonly<Record<string, unknown>>

/**
 * `FROM GRAPH_TABLE(...)` (SQL:2023) or `cypher(...)` (Apache AGE): a source for selectFrom().
 * The pattern is opaque text; interpolated values are bound as parameters.
 */
export class GraphTable<Row extends GraphRow> {
  readonly #builder: GraphTableBuilder

  constructor(builder: GraphTableBuilder) {
    this.#builder = builder
  }

  match(strings: TemplateStringsArray, ...values: unknown[]): GraphTable<Row> {
    return new GraphTable(this.#builder.match(strings, ...values))
  }

  where(predicate: ExpressionLike<boolean | null>): GraphTable<Row> {
    return new GraphTable(this.#builder.where(predicate as unknown as LegacyExpression<boolean>))
  }

  /** The projected columns: output name -> pattern expression. Their values are `unknown` until typed(). */
  columns<M extends Readonly<Record<string, string>>>(
    projected: M,
  ): GraphTable<{ [K in keyof M]: unknown }> {
    return new GraphTable(this.#builder.columns({ ...projected }))
  }

  /** Declares the column types the pattern produces. */
  typed<R extends { [K in keyof Row]: unknown }>(): GraphTable<R> {
    return this as unknown as GraphTable<R>
  }

  as<A extends string>(alias: A): GraphSource<A, Row> {
    const node: GraphTableNode = this.#builder.as(alias).build()
    return new GraphSource<A, Row>(alias, node)
  }
}

export function graphTable(graph: string): GraphTable<GraphRow> {
  return new GraphTable<GraphRow>(legacyGraphTable(graph))
}
