import type { AlterTableAction, DDLNode, IndexColumnNode } from "../ast/ddl-nodes.ts"
import type { ExpressionNode, TableRefNode } from "../ast/nodes.ts"
import { runQuery } from "../driver/execute.ts"
import { SumakError } from "../errors.ts"
import { DDLPrinter } from "../printer/ddl.ts"
import type { CompiledQuery } from "../types.ts"
import type { MigrationDb } from "./db.ts"
import { tableRefOf } from "./diff.ts"
import { NO_LIMIT } from "./lock.ts"
import { keyOf, planChanges } from "./plan-changes.ts"
import { REBUILD_PREFIX } from "./rebuild-sqlite.ts"

/**
 * Thrown by `runPlan` and `applyMigration` before the first statement, when the rows of the
 * database do not allow a step of the plan: a column that becomes NOT NULL has a NULL, or a new
 * unique key has duplicates. `count` is the number of rows with a NULL, or of keys that more than
 * one row has. The message names the table and the columns, never a value.
 *
 * ```ts
 * import { applyMigration, MigrationWouldFailError } from "sumak/migrate"
 *
 * try {
 *   await applyMigration(db, before, after)
 * } catch (err) {
 *   if (err instanceof MigrationWouldFailError) console.error(err.table, err.columns, err.count)
 * }
 * ```
 */
export class MigrationWouldFailError extends SumakError {
  readonly code = "SUMAK_MIGRATE_WOULD_FAIL"
  readonly reason: "null" | "duplicate"
  readonly table: string
  readonly columns: readonly string[]
  readonly count: number

  constructor(args: {
    reason: "null" | "duplicate"
    table: string
    columns: readonly string[]
    count: number
  }) {
    const { reason, table, columns, count } = args
    const names = columns.map((c) => `${table}.${c}`).join(", ")
    super(
      reason === "null"
        ? `cannot make ${names} NOT NULL: ${count} ${count === 1 ? "row has" : "rows have"} a NULL in it. Nothing was changed; fill ${count === 1 ? "it" : "them"} first.`
        : `cannot add a unique key on ${names}: ${count} ${count === 1 ? "value occurs" : "values occur"} in more than one row. Nothing was changed; remove the duplicates first.`,
    )
    this.name = "MigrationWouldFailError"
    this.reason = reason
    this.table = table
    this.columns = columns
    this.count = count
  }
}

interface Probe {
  readonly query: CompiledQuery
  readonly reason: "null" | "duplicate"
  readonly table: string
  readonly columns: readonly string[]
}

/** Read whether the rows allow the plan, before anything of it runs. */
export async function assertDataFits(
  db: MigrationDb,
  nodes: readonly DDLNode[],
  searchPath?: string,
): Promise<void> {
  const driver = db.driverOrNull()
  if (driver === undefined) return
  const asked = new Set<string>()
  for (const { query, ...what } of probes(db, nodes, searchPath)) {
    if (asked.has(query.sql)) continue
    asked.add(query.sql)
    const rows = (await runQuery(driver, query, (r) => r, NO_LIMIT, db.runContext?.())) as {
      n?: unknown
    }[]
    const count = Number(rows[0]?.n ?? 0)
    if (count > 0) throw new MigrationWouldFailError({ ...what, count })
  }
}

function* probes(
  db: MigrationDb,
  nodes: readonly DDLNode[],
  searchPath: string | undefined,
): Generator<Probe> {
  const dialect = db.dialectName()
  const printer = new DDLPrinter(dialect, undefined, db.dialect)
  const changes = planChanges(nodes, dialect)
  const old = namesBefore(nodes)

  // What the plan writes itself is not in the database yet.
  const written = new Set<string>()
  const changed = new Set<string>()
  for (const { table, change } of changes) {
    const key = keyOf(table)
    if (!("kind" in change)) continue
    if (change.kind === "add_column") written.add(`${key}.${change.column.name}`)
    if (convertsValues(change) && (dialect === "pg" || dialect === "sqlite")) {
      written.add(`${key}.${change.column}`)
    }
    if (["add_column", "rename_column", "alter_column"].includes(change.kind)) changed.add(key)
  }
  const createsNames = nodes.some((n) => /^(?:create|alter)_(?:type|function)/.test(n.type))
  const otherPath = dialect === "pg" && searchPath !== undefined && searchPath !== "public"

  const located = (table: TableRefNode): TableRefNode => {
    const ref = tableRefOf(old.table(keyOf(table)))
    return dialect === "pg" && ref.schema === undefined && searchPath !== undefined
      ? { ...ref, schema: searchPath }
      : ref
  }
  const duplicates = (
    table: TableRefNode,
    columns: readonly IndexColumnNode[],
    nullsNotDistinct: boolean,
    where?: ExpressionNode,
  ): Probe | undefined => {
    const key = keyOf(table)
    if (columns.some((c) => c.column !== undefined && written.has(`${key}.${c.column}`))) return
    const computed = where !== undefined || columns.some((c) => c.expression !== undefined)
    // Its text can name what the plan creates or renames, or what only the search_path finds.
    const renamed = old.table(key) !== key
    if (computed && (changed.has(key) || renamed || createsNames || otherPath)) return
    const query = printer.printDuplicateCount(
      located(table),
      columns.map((c) =>
        c.column === undefined ? c : { ...c, column: old.column(key, c.column) },
      ),
      {
        nullsEqual: dialect === "mssql" || nullsNotDistinct,
        ...(where === undefined ? {} : { where }),
      },
    )
    // A multi-valued index key, CAST(… AS UNSIGNED ARRAY), exists only inside an index.
    if (computed && dialect === "mysql" && /\barray\s*\)/i.test(query.sql)) return
    return {
      reason: "duplicate",
      table: key,
      columns: columns.map((c) => c.column ?? "(expression)"),
      query,
    }
  }

  for (const { table, change } of changes) {
    const key = keyOf(table)
    let probe: Probe | undefined
    if ("type" in change) {
      if (change.type === "create_index" && change.unique && !change.onView) {
        probe = duplicates(table, change.columns, false, change.where)
      }
    } else if (change.kind === "alter_column" && change.set.type === "set_not_null") {
      if (written.has(`${key}.${change.column}`)) continue
      probe = {
        reason: "null",
        table: key,
        columns: [change.column],
        query: printer.printNullCount(located(table), old.column(key, change.column)),
      }
    } else if (change.kind === "add_constraint") {
      const c = change.constraint
      if (c.type !== "unique_constraint" && c.type !== "pk_constraint") continue
      probe = duplicates(
        table,
        c.columns.map((column) => ({ column })),
        c.type === "unique_constraint" && c.nullsNotDistinct === true,
      )
    }
    if (probe !== undefined) yield probe
  }
}

function convertsValues(
  action: AlterTableAction,
): action is Extract<AlterTableAction, { kind: "alter_column" }> {
  return (
    action.kind === "alter_column" &&
    action.set.type === "set_data_type" &&
    action.set.using !== undefined
  )
}

/** The names the database still has for what the plan renames. */
export function namesBefore(nodes: readonly DDLNode[]): {
  table: (key: string) => string
  column: (table: string, column: string) => string
} {
  const tables = new Map<string, string>()
  const columns = new Map<string, string>()
  for (const n of nodes) {
    if (n.type !== "alter_table" || n.table.name.startsWith(REBUILD_PREFIX)) continue
    const key = keyOf(n.table)
    for (const a of n.actions) {
      if (a.kind === "rename_table") tables.set(keyOf({ ...n.table, name: a.to }), key)
      if (a.kind === "rename_column") columns.set(`${key}.${a.to}`, a.from)
    }
  }
  return {
    table: (key) => tables.get(key) ?? key,
    column: (table, column) => columns.get(`${table}.${column}`) ?? column,
  }
}
