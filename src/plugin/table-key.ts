import type { AnySchema } from "../schema/define-schema.ts"

export type TableKeys = ReadonlySet<string>

/**
 * The key a plugin option uses for a table reference: `schema.name` when `known` has that key,
 * else the bare name. A schema set by `withSchema` on a plain table is not part of its key.
 *
 * @internal
 */
export function tableKey(
  ref: { readonly name: string; readonly schema?: string | undefined },
  known: TableKeys,
): string {
  if (ref.schema !== undefined) {
    const qualified = `${ref.schema}.${ref.name}`
    if (known.has(qualified)) return qualified
  }
  return ref.name
}

const keysOfSchema = new WeakMap<object, TableKeys>()

/**
 * Every table and view key of a schema.
 *
 * @internal
 */
export function schemaTableKeys(schema: AnySchema | undefined): TableKeys | undefined {
  if (schema === undefined) return undefined
  let keys = keysOfSchema.get(schema)
  if (keys === undefined) {
    keys = new Set([...Object.keys(schema.normalized), ...Object.keys(schema.objects.views)])
    keysOfSchema.set(schema, keys)
  }
  return keys
}
