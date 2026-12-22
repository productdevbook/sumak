import type { AlterTableAction, DDLNode } from "../ast/ddl-nodes.ts"
import { InvalidMigrationPlanError } from "../errors.ts"
import { joinTableKey } from "../schema/table-key.ts"
import type { MigrationDb } from "./db.ts"
import { normalizeSchema, splitSchema } from "./diff.ts"
import type { SchemaLike } from "./diff.ts"
import type { LiveSchema } from "./live.ts"
import { planMigration } from "./runner.ts"
import type { MigrationPlan } from "./runner.ts"
import { EnumMigrationError } from "./schema-objects.ts"

/** The plan, or why none can be made; either way the two sides differ. */
export function planOrReason(make: () => MigrationPlan): MigrationPlan | string {
  try {
    return make()
  } catch (error) {
    if (error instanceof InvalidMigrationPlanError || error instanceof EnumMigrationError) {
      return error.message
    }
    throw error
  }
}

/**
 * What the live database has or lacks against `desired`, one line each: `index ix exists only in
 * live`, `column t.c is missing in live`, and for anything else the SQL that would restore it.
 * `live` is what `readLiveSchema(db, desired)` returned.
 */
export function liveDifferences(db: MigrationDb, live: LiveSchema, desired: SchemaLike): string[] {
  const lines = live.removals.map((r) => `${r} exists only in live`)
  const missing = takeMissingColumns(live.before, desired)
  lines.push(...missing.map((c) => `column ${c} is missing in live`))

  const plan = planOrReason(() =>
    planMigration(db, live.before, desired, { allowDestructive: true, enumRebuild: true }),
  )
  if (typeof plan === "string") return [...lines, plan]

  const { nodes, steps } = plan
  const parts = nodes.map(partsOf)
  const dropped = new Set(parts.flatMap((p) => p.dropped))
  const removals = new Set(live.removals)
  const rebuilt = new Set(
    nodes.flatMap((n) =>
      n.type === "create_table" && n.rebuildOf !== undefined ? [n.rebuildOf] : [],
    ),
  )
  const wholeTables = new Set<string>()
  for (const { created } of parts) {
    for (const label of created) if (label.startsWith("table ")) wholeTables.add(label.slice(6))
  }
  const wholeViews = new Set(
    nodes.flatMap((n) => (n.type === "create_view" ? [joinTableKey(n.schema, n.name)] : [])),
  )
  for (const label of removals) if (label.startsWith("table ")) wholeTables.add(label.slice(6))

  for (const [i, node] of nodes.entries()) {
    const { created, dropped: gone, named } = parts[i]!
    const table = tableOf(node)
    const creates = node.type === "create_table" || node.type === "create_virtual_table"
    if (table !== undefined && wholeTables.has(table) && !creates) continue
    if (node.type === "create_index" && node.onView && wholeViews.has(table!)) continue
    const explained =
      named &&
      !(table !== undefined && rebuilt.has(table)) &&
      gone.every((label) => removals.has(label)) &&
      created.every((label) => !dropped.has(label))
    if (explained) lines.push(...created.map((label) => `${label} is missing in live`))
    else lines.push(`${steps[i]!.sql};`)
  }
  return lines
}

/**
 * Give `before` the columns only `desired` has and return their names. The plan would refuse a
 * missing NOT NULL column for want of a value to fill it with, and nothing is filled here.
 */
function takeMissingColumns(before: SchemaLike, desired: SchemaLike): string[] {
  const live = normalizeSchema(splitSchema(before).tables)
  const missing: string[] = []
  for (const [key, table] of Object.entries(normalizeSchema(splitSchema(desired).tables))) {
    const columns = live[key]?.columns
    if (columns === undefined) continue
    for (const [name, column] of Object.entries(table.columns)) {
      if (Object.hasOwn(columns, name)) continue
      columns[name] = column
      missing.push(`${key}.${name}`)
    }
  }
  return missing
}

interface NodeParts {
  /** What the statement drops and creates, named the way `LiveSchema.removals` names it. */
  readonly dropped: readonly string[]
  readonly created: readonly string[]
  /** Whether those names say all of it. */
  readonly named: boolean
}

const drops = (...dropped: string[]): NodeParts => ({ dropped, created: [], named: true })
const creates = (...created: string[]): NodeParts => ({ dropped: [], created, named: true })

function partsOf(node: DDLNode): NodeParts {
  switch (node.type) {
    case "create_table":
      return node.rebuildOf === undefined
        ? creates(`table ${tableOf(node)}`)
        : { ...creates(), named: false }
    case "create_virtual_table":
      return node.recreated ? { ...creates(), named: false } : creates(`table ${tableOf(node)}`)
    case "drop_table":
      return { ...drops(`table ${tableOf(node)}`), named: node.rebuild !== true }
    case "create_index":
      return creates(`index ${node.name}`)
    case "drop_index":
      return drops(`index ${node.name}`)
    case "create_view":
      return creates(`${viewKind(node)} ${joinTableKey(node.schema, node.name)}`)
    case "drop_view":
      return drops(`${viewKind(node)} ${node.name}`)
    case "create_trigger":
      return creates(`trigger ${node.name} on ${tableOf(node)}`)
    case "drop_trigger":
      return drops(`trigger ${node.name} on ${tableOf(node)}`)
    case "create_policy":
      return creates(`policy ${node.name} on ${tableOf(node)}`)
    case "drop_policy":
      return drops(`policy ${node.name} on ${tableOf(node)}`)
    case "create_type_enum":
      return creates(`enum ${node.name}`)
    case "drop_type":
      return drops(...node.names.map((name) => `enum ${name}`))
    case "create_sequence":
      return creates(`sequence ${joinTableKey(node.schema, node.name)}`)
    case "drop_sequence":
      return drops(`sequence ${joinTableKey(node.schema, node.name)}`)
    case "drop_function":
      return drops(
        `function ${joinTableKey(node.schema, node.name)}(${(node.argTypes ?? []).join(", ")})`,
      )
    case "alter_table": {
      const parts = node.actions.map((action) => actionParts(action, tableOf(node)!))
      return {
        dropped: parts.flatMap((p) => p.dropped),
        created: parts.flatMap((p) => p.created),
        named: parts.every((p) => p.named),
      }
    }
    default:
      return { dropped: [], created: [], named: false }
  }
}

function actionParts(action: AlterTableAction, table: string): NodeParts {
  if (action.kind === "drop_column") return drops(`column ${table}.${action.column}`)
  if (action.kind === "drop_constraint") return drops(`constraint ${action.name} on ${table}`)
  if (action.kind === "add_constraint" && action.constraint.name !== undefined) {
    return creates(`constraint ${action.constraint.name} on ${table}`)
  }
  if (action.kind === "set_rls" && (action.mode === "disable" || action.mode === "no_force")) {
    return drops(`row level security on ${table}`)
  }
  return { dropped: [], created: [], named: false }
}

const viewKind = (node: { materialized?: boolean }): string =>
  node.materialized ? "materialized view" : "view"

function tableOf(node: DDLNode): string | undefined {
  switch (node.type) {
    case "create_table":
    case "create_virtual_table":
    case "fill_virtual_table":
    case "drop_table":
    case "alter_table":
      return joinTableKey(node.table.schema, node.table.name)
    case "create_index":
    case "create_trigger":
    case "drop_trigger":
    case "create_policy":
    case "drop_policy":
      return joinTableKey(node.schema, node.table)
    case "drop_index":
      return node.table === undefined ? undefined : joinTableKey(node.schema, node.table)
    case "comment_on":
      return joinTableKey(node.schema, node.tableName)
    default:
      return undefined
  }
}
