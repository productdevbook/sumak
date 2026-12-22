import type { Expression } from "../query/expression.ts"

/** The computed fields one declaration gave a table. */
export interface ComputedFields {
  readonly names: readonly string[]
  /** The expression of one over the columns of `row`, whatever alias the table has in the query. */
  readonly field: (name: string, row: object) => Expression<unknown>
}

export type ComputedMap = ReadonlyMap<string, readonly ComputedFields[]>

const computedMaps = new WeakMap<object, ComputedMap>()

export function keepComputed(schema: object, computed: ComputedMap | undefined): void {
  if (computed !== undefined) computedMaps.set(schema, computed)
}

/** The computed fields of a schema by table key; `undefined` when it has none. */
export function computedOf(schema: object): ComputedMap | undefined {
  return computedMaps.get(schema)
}
