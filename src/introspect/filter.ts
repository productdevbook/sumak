import { columnConstraintName } from "../utils/constraint-name.ts"
import { compileGlobs } from "../utils/globs.ts"
import type { IntrospectedColumn, IntrospectedSchema, IntrospectedTable } from "./types.ts"

/** The names of tables and views, as `defineSchema` keys them, that an introspection keeps. */
export interface TableFilterOptions {
  readonly include?: readonly string[]
  readonly exclude?: readonly string[]
}

export function filterIntrospected(
  schema: IntrospectedSchema,
  options: TableFilterOptions,
): IntrospectedSchema {
  if (options.include === undefined && options.exclude === undefined) return schema
  const included = options.include && compileGlobs(options.include, "include")
  const excluded = compileGlobs(options.exclude ?? [], "exclude")
  const keep = (key: string): boolean =>
    (included === undefined || included(key) !== undefined) && excluded(key) === undefined

  const others = new Set(schema.schemas ?? [])
  const keyOf = (o: { readonly schema?: string }, name: string): string =>
    o.schema !== undefined && others.has(o.schema) ? `${o.schema}.${name}` : name
  const live = new Set(schema.tables.map((t) => keyOf(t, t.name)))
  const warnings = [...(schema.warnings ?? [])]
  const gone = (table: string): boolean => live.has(table) && !keep(table)

  const withoutKeys = (t: IntrospectedTable): IntrospectedTable => {
    const table = keyOf(t, t.name)
    const listed = t.constraints?.foreignKeys ?? []
    const warn = (name: string | undefined, columns: readonly string[], target: string): void => {
      const key =
        name !== undefined
          ? `foreign key "${name}"`
          : schema.dialect === "sqlite" || columns.length > 1
            ? `foreign key (${columns.join(", ")})`
            : `foreign key "${columnConstraintName(t.name, columns[0]!, "foreign_key")}"`
      warnings.push(
        `${key} on "${table}" references the excluded table "${target}"; it is left out`,
      )
    }
    for (const f of listed) {
      if (gone(f.references.table)) warn(f.name, f.columns, f.references.table)
    }
    const columns = t.columns.map((c): IntrospectedColumn => {
      if (c.references === undefined || !gone(c.references.table)) return c
      if (!listed.some((f) => f.columns.length === 1 && f.columns[0] === c.name)) {
        warn(undefined, [c.name], c.references.table)
      }
      const { references: _references, ...rest } = c
      return rest
    })
    const { foreignKeys: _foreignKeys, ...constraints } = t.constraints ?? {}
    const foreignKeys = listed.filter((f) => !gone(f.references.table))
    return {
      ...t,
      columns,
      ...(t.constraints === undefined
        ? {}
        : {
            constraints: { ...constraints, ...(foreignKeys.length === 0 ? {} : { foreignKeys }) },
          }),
    }
  }

  const kept = schema.tables.filter((t) => {
    if (!keep(keyOf(t, t.name))) return false
    const content = t.fts5?.content
    if (content === undefined || !gone(content)) return true
    warnings.push(`FTS5 table "${t.name}" indexes the excluded table "${content}"; it is left out`)
    return false
  })
  const onKept = <T extends { readonly table: string; readonly schema?: string }>(
    list: readonly T[] | undefined,
  ): T[] | undefined => list?.filter((o) => keep(keyOf(o, o.table)))
  const triggers = onKept(schema.triggers)
  const policies = onKept(schema.policies)
  const grants = onKept(schema.grants)
  return {
    ...schema,
    tables: kept.map(withoutKeys),
    ...(schema.views === undefined
      ? {}
      : { views: schema.views.filter((v) => keep(keyOf(v, v.name))) }),
    ...(triggers === undefined ? {} : { triggers }),
    ...(policies === undefined ? {} : { policies }),
    ...(grants === undefined ? {} : { grants }),
    ...(schema.rls === undefined
      ? {}
      : { rls: Object.fromEntries(Object.entries(schema.rls).filter(([key]) => keep(key))) }),
    ...(warnings.length === 0 ? {} : { warnings }),
  }
}
