import type { Deferrable } from "../ast/ddl-nodes.ts"
import type { RawNode } from "../ast/nodes.ts"
import { ColumnBuilder } from "../schema/column.ts"
import type { ColumnDef } from "../schema/column.ts"
import type { SQLDialect } from "../types.ts"
import { sameCollation } from "../utils/collation.ts"
import { deferrableClause } from "../utils/deferrable.ts"
import { canonicalJson } from "./schema-objects.ts"

export interface LiveColumn {
  name: string
  type: string
  notNull: boolean
  default?: string
  identity?: "always" | "byDefault"
  collation?: string
  /** The collation the column would have without a COLLATE of its own. */
  defaultCollation?: string
  /** MySQL `ON UPDATE CURRENT_TIMESTAMP`. */
  onUpdateNow?: boolean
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

/** The collation of a live column when it is not the one every column gets. */
function ownCollation(c: LiveColumn, dialect: SQLDialect): string | undefined {
  return c.collation === undefined || sameCollation(c.collation, c.defaultCollation, dialect)
    ? undefined
    : c.collation
}

/**
 * The collation on the `before` side: the live one when the schema declares another, and a kept one,
 * which no step changes, when the schema does not mention it.
 */
function withLiveCollation(
  def: ColumnDef,
  live: LiveColumn,
  scratch: LiveColumn,
  dialect: SQLDialect,
  report: { readonly table: string; readonly out: Outcome },
): ColumnDef {
  if (def.collation !== undefined) {
    if (sameCollation(live.collation, scratch.collation, dialect)) return def
    const { collation: _collation, ...rest } = def
    return live.collation === undefined ? rest : { ...rest, collation: live.collation }
  }
  const kept = ownCollation(live, dialect)
  if (kept === undefined) return def
  if (!sameCollation(kept, scratch.collation, dialect)) {
    report.out.warnings.push(
      `${report.table}.${live.name} has the collation ${kept}, which the schema does not say; it stays so. Declare .collate("${kept}") to keep it in the schema, or .collate("${live.defaultCollation}") to change it`,
    )
  }
  return { ...def, keptCollation: kept }
}

/** Like {@link withLiveCollation}, for `ON UPDATE CURRENT_TIMESTAMP`. */
function withLiveOnUpdate(
  def: ColumnDef,
  live: LiveColumn,
  scratch: LiveColumn,
  report: { readonly table: string; readonly out: Outcome },
): ColumnDef {
  const has = live.onUpdateNow === true
  if (def.onUpdateNow !== undefined)
    return def.onUpdateNow === has ? def : { ...def, onUpdateNow: has }
  if (!has) return def
  if (!scratch.onUpdateNow) {
    report.out.warnings.push(
      `${report.table}.${live.name} has ON UPDATE CURRENT_TIMESTAMP, which the schema does not say; it stays so. Declare .onUpdateNow() to keep it in the schema, or .onUpdateNow(false) to take it off`,
    )
  }
  return { ...def, keptOnUpdateNow: true }
}

export function liveBuilder(c: LiveColumn, dialect: SQLDialect): ColumnBuilder<unknown> {
  const keptCollation = ownCollation(c, dialect)
  return new ColumnBuilder(c.type, {
    isNotNull: c.notNull,
    ...(c.default === undefined ? {} : { hasDefault: true, defaultExpression: raw(c.default) }),
    ...(c.identity === undefined ? {} : { identity: { kind: c.identity, options: {} } }),
    ...(keptCollation === undefined ? {} : { keptCollation }),
    ...(c.onUpdateNow ? { keptOnUpdateNow: true } : {}),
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
  dialect: SQLDialect,
  report: { readonly table: string; readonly out: Outcome },
): ColumnBuilder<any, any, any> {
  let def: ColumnDef = withLiveCollation(user._def, live, scratch, dialect, report)
  if (dialect === "mysql") def = withLiveOnUpdate(def, live, scratch, report)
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
