import type { CreateViewNode } from "../ast/ddl-nodes.ts"
import type { CTENode, JoinNode, SelectNode } from "../ast/nodes.ts"
import { outputName } from "../ast/output-name.ts"
import { UnknownColumnError } from "../errors.ts"
import { computedOf } from "../schema/computed-map.ts"
import type { ComputedFields } from "../schema/computed-map.ts"
import type { AnySchema } from "../schema/define-schema.ts"
import { addedColumns } from "./map-names.ts"
import { findTable } from "./scope-resolve.ts"

/** The column names a source is known to have. */
export interface KnownColumns {
  has(name: string): boolean
  names(): Iterable<string>
  /** The fields of `withComputed()`, which `has` and `names` leave out. */
  readonly computed?: readonly ComputedFields[] | undefined
}

/** One alias of a statement; `columns` is `undefined` when the names of the source are not known. */
export interface ScopeSource {
  readonly alias: string
  readonly columns: KnownColumns | undefined
}

/** A CTE a statement can read. One without a query is the CTE that is still being written. */
export interface VisibleCte extends Pick<CTENode, "search" | "cycle"> {
  readonly name: string
  readonly query?: SelectNode
  readonly recursive?: boolean
}

/** The columns of one table of a schema: one object for every statement that reads it. */
class TableColumns implements KnownColumns {
  readonly #columns: Readonly<Record<string, unknown>>
  /** What a callback gets for this table, by its alias; `scope.ts` fills it. */
  readonly rows = new Map<string, object>()
  /** What a callback gets in a statement that has no other source, by its alias. */
  readonly tables = new Map<string, object>()

  constructor(columns: Readonly<Record<string, unknown>>) {
    this.#columns = columns
  }

  has(name: string): boolean {
    return Object.hasOwn(this.#columns, name)
  }

  names(): string[] {
    return Object.keys(this.#columns)
  }
}

const known = new WeakMap<object, TableColumns>()

function sharedColumns(columns: Readonly<Record<string, unknown>>): TableColumns {
  let found = known.get(columns)
  if (found === undefined) {
    found = new TableColumns(columns)
    known.set(columns, found)
  }
  return found
}

/** What statements share of a table; `undefined` when `columns` are those of one statement. */
export function sharedOf(
  columns: KnownColumns | undefined,
): Pick<TableColumns, "rows" | "tables"> | undefined {
  return columns instanceof TableColumns ? columns : undefined
}

export type ScopeRef = NonNullable<SelectNode["from"]> | JoinNode["table"]

const ofSet = (names: ReadonlySet<string>): KnownColumns => ({
  has: (name) => names.has(name),
  names: () => names,
})

function cteColumns(
  ctes: readonly VisibleCte[],
  index: number,
  schema: AnySchema | undefined,
): KnownColumns | undefined {
  const cte = ctes[index]!
  if (cte.query === undefined) return undefined
  const before = ctes.slice(0, index)
  const columns = outputColumns(
    cte.query,
    schema,
    cte.recursive === true ? [...before, { name: cte.name }] : before,
  )
  const added = addedColumns(cte)
  return columns === undefined || added.length === 0
    ? columns
    : ofSet(new Set([...columns.names(), ...added]))
}

function viewColumns(view: CreateViewNode, schema: AnySchema): KnownColumns | undefined {
  if (view.columns?.length) return ofSet(new Set(view.columns))
  return view.asSelect === undefined ? undefined : outputColumns(view.asSelect, schema, [])
}

/** The columns of a table of the schema. */
export function tableColumns(schema: AnySchema, key: string): KnownColumns {
  const { columns } = schema.normalized[key]!
  const computed = computedOf(schema)?.get(key)
  if (computed === undefined) return sharedColumns(columns)
  // Not shared: the callback of a computed field may read a value that differs per statement.
  return {
    has: (name) => Object.hasOwn(columns, name),
    names: () => Object.keys(columns),
    computed,
  }
}

function columnsOfRef(
  ref: ScopeRef,
  schema: AnySchema | undefined,
  ctes: readonly VisibleCte[],
): KnownColumns | undefined {
  if (ref.type === "values_clause") return ofSet(new Set(ref.columnAliases))
  if (ref.type === "table_function") return ofSet(new Set(ref.columns))
  if (ref.type === "subquery") {
    return ref.columnAliases?.length
      ? ofSet(new Set(ref.columnAliases))
      : outputColumns(ref.query, schema, ctes)
  }
  if (ref.type !== "table_ref") return undefined
  if (ref.schema === undefined) {
    const index = ctes.findLastIndex((c) => c.name === ref.name)
    if (index >= 0) return cteColumns(ctes, index, schema)
  }
  if (schema === undefined) return undefined
  const table = findTable(schema.normalized, ref)
  if (table !== undefined) return tableColumns(schema, table.key)
  const view = findTable(schema.objects.views, ref)?.table
  return view === undefined ? undefined : viewColumns(view, schema)
}

/** The output names of a query, or `undefined` when one of them has no name or is not known. */
export function outputColumns(
  query: SelectNode,
  schema: AnySchema | undefined,
  outer: readonly VisibleCte[],
): KnownColumns | undefined {
  const ctes = query.ctes.length === 0 ? outer : [...outer, ...query.ctes]
  const columns = query.columns.length === 0 ? [{ type: "star" as const }] : query.columns
  const out = new Set<string>()
  for (const item of columns) {
    if (item.type !== "star") {
      const name = outputName(item)
      if (name === undefined) return undefined
      out.add(name)
      continue
    }
    const sources = scopeSources([query.from, ...query.joins.map((j) => j.table)], schema, ctes)
    for (const source of sources) {
      if (item.table !== undefined && item.table !== source.alias) continue
      if (source.columns === undefined) return undefined
      for (const name of source.columns.names()) out.add(name)
    }
  }
  return ofSet(out)
}

/** A source of a statement, whose columns are looked up when they are first asked for. */
class Source implements ScopeSource {
  readonly alias: string
  readonly #ref: ScopeRef
  readonly #schema: AnySchema | undefined
  readonly #ctes: readonly VisibleCte[]
  #resolved = false
  #columns: KnownColumns | undefined

  constructor(ref: ScopeRef, schema: AnySchema | undefined, ctes: readonly VisibleCte[]) {
    this.alias = ref.alias ?? (ref.type === "table_ref" ? ref.name : "")
    this.#ref = ref
    this.#schema = schema
    this.#ctes = ctes
  }

  get columns(): KnownColumns | undefined {
    if (!this.#resolved) {
      this.#columns = columnsOfRef(this.#ref, this.#schema, this.#ctes)
      this.#resolved = true
    }
    return this.#columns
  }
}

/** The aliases a statement can read, each with the columns it is known to have. */
export function scopeSources(
  refs: readonly (ScopeRef | undefined)[],
  schema: AnySchema | undefined,
  ctes: readonly VisibleCte[],
): ScopeSource[] {
  const sources: ScopeSource[] = []
  for (const ref of refs) {
    if (ref !== undefined) sources.push(new Source(ref, schema, ctes))
  }
  return sources
}

/**
 * Refuses a column name no source has. Nothing is checked while a source has unknown names, and
 * `outputs` holds the select-list aliases a clause may name as well.
 */
export function assertColumnNames(
  names: readonly unknown[],
  sources: readonly ScopeSource[],
  outputs?: () => ReadonlySet<string>,
): void {
  for (const name of names) {
    if (typeof name !== "string") continue
    if (sources.some((s) => s.columns === undefined || s.columns.has(name))) continue
    const aliases = outputs?.()
    if (aliases?.has(name)) continue
    throw new UnknownColumnError({
      table: sources.map((s) => s.alias),
      column: name,
      known: [...(aliases ?? []), ...sources.flatMap((s) => [...s.columns!.names()])],
    })
  }
}

/** The scope of a write: its target, which is never a CTE, and the sources it reads. */
export function writeSources(
  target: ScopeRef,
  refs: readonly (ScopeRef | undefined)[],
  schema: AnySchema | undefined,
  ctes: readonly VisibleCte[],
): ScopeSource[] {
  return [...scopeSources([target], schema, []), ...scopeSources(refs, schema, ctes)]
}
