import { InvalidConfigError } from "../errors.ts"
import type { AnySchema } from "../schema/define-schema.ts"
import { nameMapOf } from "../schema/define-schema.ts"
import { pluginSchema } from "./bind.ts"
import { schemaTableKeys } from "./table-key.ts"
import type { SumakPlugin } from "./types.ts"

/**
 * A plugin option that names a table or column the schema does not have filters nothing, so it
 * is an error at construction instead of a silent no-op.
 *
 * @internal
 */
export function validatePluginTargets(schema: AnySchema, plugins: readonly SumakPlugin[]): void {
  const columnsOf = new Map<string, ReadonlySet<string>>()
  for (const [table, entry] of Object.entries(schema.normalized)) {
    columnsOf.set(table, new Set(Object.keys(entry.columns)))
  }
  const views = new Set(Object.keys(schema.objects.views))
  const anyColumn = new Set<string>()
  for (const columns of columnsOf.values()) for (const c of columns) anyColumn.add(c)

  for (const plugin of plugins) {
    const targets = plugin.targets
    if (!targets) continue
    for (const table of targets.tables ?? []) {
      if (!columnsOf.has(table) && !views.has(table)) {
        throw new InvalidConfigError(
          `Plugin "${plugin.name}" names the table "${table}", which is not in the schema. Tables: [${[...columnsOf.keys(), ...views].join(", ")}].`,
        )
      }
    }
    for (const view of targets.views ?? []) {
      if (!views.has(view)) {
        throw new InvalidConfigError(
          `Plugin "${plugin.name}" names the view "${view}", which is not a view of the schema. Views: [${[...views].join(", ")}].`,
        )
      }
    }
    for (const { table, column } of targets.columns ?? []) {
      if (table !== undefined && views.has(table)) continue
      const known = table === undefined ? anyColumn : columnsOf.get(table)
      if (known === undefined) {
        throw new InvalidConfigError(
          `Plugin "${plugin.name}" names the table "${table}", which is not in the schema.`,
        )
      }
      if (!known.has(column)) {
        throw new InvalidConfigError(
          table === undefined
            ? `Plugin "${plugin.name}" names the column "${column}", which no table of the schema has.`
            : `Plugin "${plugin.name}" names the column "${table}.${column}", which is not in the schema.`,
        )
      }
    }
  }
}

/**
 * Validates the plugins against the schema and hands each its table keys and views.
 *
 * @internal
 */
export function adoptPlugins(schema: AnySchema, plugins: readonly SumakPlugin[]): SumakPlugin[] {
  const view = pluginSchema(nameMapOf(schema), new Set(Object.keys(schema.normalized)))
  const bound = plugins.map((p) => p.bind?.(view) ?? p)
  validatePluginTargets(schema, bound)
  const views = schema.objects.views
  const keys = schemaTableKeys(schema)!
  return bound.map((p) => {
    const keyed = p.forTables?.(keys) ?? p
    return keyed.forViews?.(views) ?? keyed
  })
}
