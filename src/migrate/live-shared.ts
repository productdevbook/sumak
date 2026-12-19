import type { RawNode } from "../ast/nodes.ts"
import { ColumnBuilder } from "../schema/column.ts"
import type { ColumnDef } from "../schema/column.ts"
import type { SQLDialect } from "../types.ts"
import { canonicalJson } from "./schema-objects.ts"

export interface LiveColumn {
  name: string
  type: string
  notNull: boolean
  default?: string
  identity?: "always" | "byDefault"
}

export interface Outcome {
  removals: string[]
  warnings: string[]
}

export const raw = (sql: string): RawNode => ({ type: "raw", sql, params: [] })

export const same = (a: unknown, b: unknown): boolean => canonicalJson(a) === canonicalJson(b)

export function liveBuilder(c: LiveColumn): ColumnBuilder<unknown> {
  return new ColumnBuilder(c.type, {
    isNotNull: c.notNull,
    ...(c.default === undefined ? {} : { hasDefault: true, defaultExpression: raw(c.default) }),
    ...(c.identity === undefined ? {} : { identity: { kind: c.identity, options: {} } }),
  })
}

/**
 * The schema's own column, with the attributes the live database holds differently replaced by
 * the live ones. `scratch` is the same column read back from the database the schema was built in.
 */
export function mergedColumn(
  user: ColumnBuilder<any, any, any>,
  live: LiveColumn,
  scratch: LiveColumn,
  dialect?: SQLDialect,
): ColumnBuilder<any, any, any> {
  let def: ColumnDef = user._def
  if (live.type !== scratch.type) {
    if (dialect === "mysql") {
      const { oneOf: _oneOf, enumName: _enumName, ...rest } = def
      def = { ...rest, dataType: live.type, dialectTypes: { mysql: live.type } }
    } else def = { ...def, dataType: live.type }
  }
  if (live.notNull !== scratch.notNull) def = { ...def, isNotNull: live.notNull }
  if (live.identity !== scratch.identity) {
    const next: Record<string, unknown> = { ...def }
    if (live.identity === undefined) delete next.identity
    else next.identity = { kind: live.identity, options: {} }
    def = next as unknown as ColumnDef
  }
  if (!def.isGenerated && live.default !== scratch.default) {
    const next: Record<string, unknown> = { ...def }
    delete next.defaultValue
    delete next.defaultExpression
    next.hasDefault = live.default !== undefined
    if (live.default !== undefined) next.defaultExpression = raw(live.default)
    def = next as unknown as ColumnDef
  }
  return def === user._def ? user : new ColumnBuilder(def.dataType, def)
}
