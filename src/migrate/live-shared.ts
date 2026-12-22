import type { Deferrable } from "../ast/ddl-nodes.ts"
import type { RawNode } from "../ast/nodes.ts"
import { ColumnBuilder } from "../schema/column.ts"
import type { ColumnDef } from "../schema/column.ts"
import type { SQLDialect } from "../types.ts"
import { deferrableClause } from "../utils/deferrable.ts"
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

/**
 * What the `before` side says about the deferral of a key the schema has too: what the live key has,
 * or nothing when the schema does not mention it, so that no step changes it.
 */
export function keptDeferral(
  key: string,
  live: Deferrable | undefined,
  declared: Deferrable | undefined,
  out: Outcome,
  declarable = true,
): Deferrable | undefined {
  const clause = deferrableClause(live)
  if (declared !== undefined)
    return deferrableClause(declared) === clause ? declared : live || false
  if (clause === "") return undefined
  out.warnings.push(
    declarable
      ? `${key} is ${clause}, which the schema does not say; it stays so. Declare deferrable to keep it in the schema, or deferrable: false to change it`
      : `${key} is ${clause}, which a schema cannot declare; it stays so`,
  )
  return undefined
}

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
