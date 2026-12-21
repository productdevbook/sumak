import type { JsonElementType } from "../ast/nodes.ts"
import type { SQLDialect } from "../types.ts"

/**
 * The value of a JSON table function, converted to the type the caller asked for; `undefined` when
 * the dialect's own column already has it. `value` and `type` are the printed references to the two
 * columns `json_each` and `OPENJSON` return. JSON stays text there, so a string is quoted again.
 */
export function jsonElementSql(
  dialect: SQLDialect,
  element: JsonElementType,
  value: string,
  type: string,
): string | undefined {
  if (dialect === "pg") {
    if (element === "integer") return `CAST(${value} AS int4)`
    return element === "number" ? `CAST(${value} AS float8)` : undefined
  }
  if (dialect === "sqlite") {
    if (element === "text") return `CAST(${value} AS TEXT)`
    if (element !== "json") return undefined
    return `CASE ${type} WHEN 'text' THEN json_quote(${value}) WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' ELSE ${value} END`
  }
  if (dialect === "mssql" && element === "json") {
    return `CASE ${type} WHEN 1 THEN CONCAT(N'"', STRING_ESCAPE(${value}, 'json'), N'"') ELSE ${value} END`
  }
  return undefined
}
