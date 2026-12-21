import { isDefaultName } from "./own-type.ts"
import type { IntrospectedConstraints } from "./types.ts"

export interface KeyedForeignKey {
  name: string
  columns: string[]
  references: { table: string; columns: string[] }
  onDelete: string
  onUpdate: string
}

/**
 * The table-level constraints: composite keys, CHECKs, and a single-column UNIQUE or FOREIGN KEY
 * whose name is not the one its column would give it. The primary key is always set.
 */
export function buildConstraints(
  table: string,
  pk: { name: string; columns: string[] } | undefined,
  uniqueGroups: ReadonlyMap<string, string[]> | undefined,
  checks: readonly { name: string; expression: string }[] | undefined,
  fks: ReadonlyMap<string, KeyedForeignKey> | undefined,
): IntrospectedConstraints | undefined {
  const uniques = [...(uniqueGroups ?? [])]
    .map(([name, columns]) => ({ name, columns }))
    .filter((u) => u.columns.length > 1 || !isDefaultName(u.name, table, u.columns[0]!, "unique"))
  const foreignKeys = [...(fks?.values() ?? [])].filter(
    (f) => f.columns.length > 1 || !isDefaultName(f.name, table, f.columns[0]!, "foreign_key"),
  )
  if (pk === undefined && uniques.length === 0 && !checks?.length && foreignKeys.length === 0) {
    return undefined
  }
  return {
    ...(pk === undefined
      ? {}
      : { primaryKey: pk.columns.length === 1 ? { columns: pk.columns } : pk }),
    ...(uniques.length === 0 ? {} : { uniques }),
    ...(checks === undefined || checks.length === 0 ? {} : { checks }),
    ...(foreignKeys.length === 0 ? {} : { foreignKeys }),
  }
}
