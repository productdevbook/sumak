import type { CreateViewNode } from "../ast/ddl-nodes.ts"
import type { ExpressionNode, SelectNode } from "../ast/nodes.ts"
import { InvalidSchemaError } from "../errors.ts"
import type { AnySchema } from "./define-schema.ts"
import type { NormalizedTable } from "./table.ts"

export type Casing = "snake_case" | "none"

/** What one table (or view) prints for each column key. */
export interface TableNames {
  readonly key: string
  readonly toDb: ReadonlyMap<string, string>
  readonly toKey: ReadonlyMap<string, string>
  /** Column keys in declaration order, for star expansion. */
  readonly order: readonly string[]
  /** Some key prints another name. */
  readonly differs: boolean
}

export interface NameMap {
  readonly casing: Casing
  readonly tables: Readonly<Record<string, TableNames>>
  readonly differs: boolean
}

export const NO_NAMES: NameMap = Object.freeze({
  casing: "none",
  tables: Object.freeze(Object.create(null) as Record<string, TableNames>),
  differs: false,
})

export function snake(key: string): string {
  return key
    .replaceAll(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replaceAll(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
}

export function camel(db: string): string {
  const [first = "", ...rest] = db.split("_")
  return first + rest.map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join("")
}

export function roundTrips(db: string): boolean {
  return snake(camel(db)) === db
}

export function cased(key: string, casing: Casing): string {
  return casing === "snake_case" ? snake(key) : key
}

function tableNames(
  key: string,
  keys: readonly string[],
  dbOf: (column: string) => string,
): TableNames {
  const toDb = new Map<string, string>()
  const toKey = new Map<string, string>()
  let differs = false
  for (const column of keys) {
    const db = dbOf(column)
    if (db === "" || db.includes("\u0000")) {
      throw new InvalidSchemaError(
        `defineSchema: column "${key}.${column}" is named with ${db === "" ? "an empty name" : "a NUL character"}`,
      )
    }
    const clash = toKey.get(db)
    if (clash !== undefined) {
      throw new InvalidSchemaError(
        `defineSchema: ${key}.${clash} and ${key}.${column} both print "${db}"`,
      )
    }
    toDb.set(column, db)
    toKey.set(db, column)
    if (db !== column) differs = true
  }
  return Object.freeze({ key, toDb, toKey, order: Object.freeze([...keys]), differs })
}

/** The keys of the database columns of `table`, as an error names them; a name not known stays. */
export function columnKeysOf(
  names: NameMap,
  table: string,
  columns: readonly string[],
): readonly string[] {
  if (!names.differs) return columns
  const keys = Object.hasOwn(names.tables, table)
    ? [table]
    : Object.keys(names.tables).filter((key) => key.endsWith(`.${table}`))
  // Two namespaces can hold the same name; which one failed is not told.
  if (keys.length !== 1) return columns
  const { toKey } = names.tables[keys[0]!]!
  return columns.map((column) => toKey.get(column) ?? column)
}

function selectOutputs(select: SelectNode, tables: Readonly<Record<string, TableNames>>): string[] {
  const out: string[] = []
  const from = select.from
  for (const item of select.columns) {
    if (item.type === "star") {
      const sources = [from, ...select.joins.map((j) => j.table)]
      for (const source of sources) {
        if (source?.type === "table_function") {
          if (item.table === undefined || item.table === source.alias) out.push(...source.columns)
          continue
        }
        if (source?.type !== "table_ref") continue
        if (item.table !== undefined && (source.alias ?? source.name) !== item.table) continue
        const names = Object.hasOwn(tables, source.name) ? tables[source.name] : undefined
        if (names !== undefined) out.push(...names.order)
      }
      continue
    }
    const name = outputOf(item)
    if (name !== undefined) out.push(name)
  }
  return out
}

function outputOf(expr: ExpressionNode): string | undefined {
  switch (expr.type) {
    case "column_ref":
      return expr.alias ?? expr.column
    case "aliased_expr":
    case "function_call":
    case "window_function":
    case "json_access":
    case "date_interval":
    case "full_text_search":
      return expr.alias
    default:
      return undefined
  }
}

/**
 * The name map of a schema: what every column key prints. A view prints the casing of its output
 * names; it has no `.name()`.
 */
export function buildNameMap(
  normalized: Readonly<Record<string, NormalizedTable>>,
  casing: Casing,
  views: Readonly<Record<string, CreateViewNode>>,
): NameMap {
  const tables: Record<string, TableNames> = Object.create(null) as Record<string, TableNames>
  for (const [key, table] of Object.entries(normalized)) {
    const columns = table.columns
    tables[key] = tableNames(key, Object.keys(columns), (column) => {
      const own = columns[column]!._def.name
      return own ?? cased(column, casing)
    })
  }
  if (casing === "snake_case") {
    for (const [key, view] of Object.entries(views)) {
      if (view.asSelect === undefined) continue
      const outputs = [...new Set(selectOutputs(view.asSelect, tables))]
      tables[key] = tableNames(key, outputs, (column) => cased(column, casing))
    }
  }
  const differs = Object.values(tables).some((t) => t.differs)
  return Object.freeze({ casing, tables: Object.freeze(tables), differs })
}

const nameMaps = new WeakMap<object, NameMap>()

export function keepNameMap(schema: object, names: NameMap): void {
  nameMaps.set(schema, names)
}

/** What each column key of a schema prints; the schema value of a `sumak()` instance carries it. */
export function nameMapOf(schema: Pick<AnySchema, "normalized" | "objects">): NameMap {
  const known = nameMaps.get(schema)
  if (known !== undefined) return known
  if (schema.normalized === undefined) return NO_NAMES
  return buildNameMap(schema.normalized, "none", schema.objects.views)
}
