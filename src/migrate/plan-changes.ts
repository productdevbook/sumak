import type {
  AlterTableAction,
  CreateIndexNode,
  DDLNode,
  DropIndexNode,
  RebuildCopyNode,
} from "../ast/ddl-nodes.ts"
import type { TableRefNode } from "../ast/nodes.ts"
import { tableRef } from "../ast/nodes.ts"
import { joinTableKey } from "../schema/table-key.ts"
import type { SQLDialect } from "../types.ts"
import { REBUILD_PREFIX } from "./rebuild-sqlite.ts"

/** One change to a table that is there before the plan runs, and the step that makes it. */
export interface PlanChange {
  readonly step: number
  readonly table: TableRefNode
  readonly change: AlterTableAction | CreateIndexNode | DropIndexNode | RebuildCopyNode
}

export const keyOf = (ref: TableRefNode): string => joinTableKey(ref.schema, ref.name)

/**
 * The changes of a plan to the tables that exist, and to the indexes of the materialized views that
 * do. Left out are the tables and views it creates or drops, and
 * the keys and computed columns MySQL and SQL Server only take off and put back. A SQLite rebuild
 * counts as the changes it stands for.
 */
export function planChanges(nodes: readonly DDLNode[], dialect: SQLDialect): PlanChange[] {
  const created = new Set<string>()
  const dropped = new Set<string>()
  const rebuilt = new Set<string>()
  for (const n of nodes) {
    if (n.type === "create_table" && n.rebuildOf === undefined) created.add(keyOf(n.table))
    if (n.type === "create_table" && n.rebuildOf !== undefined) rebuilt.add(n.rebuildOf)
    if (n.type === "create_view" && n.materialized) created.add(joinTableKey(n.schema, n.name))
    if (n.type === "drop_table" && n.rebuild !== true) dropped.add(keyOf(n.table))
  }
  const lifts = dialect === "mysql" || dialect === "mssql"
  const lifted = new Set<string>()
  const out: PlanChange[] = []

  const visit = (n: DDLNode, step: number): void => {
    if (n.type === "alter_table") {
      const key = keyOf(n.table)
      if (created.has(key) || n.table.name.startsWith(REBUILD_PREFIX)) return
      for (const action of n.actions) {
        if (lifts && isLift(key, action, lifted)) continue
        out.push({ step, table: n.table, change: action })
      }
    } else if (n.type === "create_index" || n.type === "drop_index") {
      const table = tableRef(n.table ?? "", undefined, n.schema)
      const key = keyOf(table)
      if (created.has(key) || dropped.has(key)) return
      const name = `${key} index ${n.name}`
      if (lifts && n.type === "drop_index" && n.recreated) lifted.add(name)
      else if (!lifted.has(name)) out.push({ step, table, change: n })
    } else if (n.type === "rebuild_copy") {
      out.push({ step, table: n.from, change: n })
      for (const replaced of n.replaces ?? []) {
        if (replaced.type === "alter_table") {
          visit(
            { ...replaced, actions: replaced.actions.filter((a) => a.kind !== "rename_column") },
            step,
          )
        } else if (replaced.type === "create_index") {
          const at = nodes.findIndex((o) => o.type === "create_index" && o.name === replaced.name)
          visit(replaced, at === -1 ? step : at)
        } else visit(replaced, step)
      }
    }
  }
  nodes.forEach((n, step) => {
    // The indexes a rebuild only puts back are not in what it replaces.
    if (n.type === "create_index" && n.schema === undefined && rebuilt.has(n.table)) return
    visit(n, step)
  })
  return out
}

function isLift(table: string, action: AlterTableAction, lifted: Set<string>): boolean {
  if ("recreated" in action && action.recreated === true) return true
  if (action.kind === "drop_primary_key") {
    lifted.add(`${table} primary key`)
    return true
  }
  if (action.kind === "drop_constraint" && action.relax) {
    lifted.add(`${table} ${action.name}`)
    return true
  }
  if (action.kind !== "add_constraint") return false
  const { name, type } = action.constraint
  return (
    lifted.has(`${table} ${name}`) ||
    (type === "pk_constraint" && lifted.has(`${table} primary key`))
  )
}
