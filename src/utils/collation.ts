import type { ColumnCollation } from "../ast/ddl-nodes.ts"
import type { SQLDialect } from "../types.ts"

/** The collation a column declares for `dialect`; a record can lack it. */
export function collationOn(
  value: ColumnCollation | undefined,
  dialect: SQLDialect,
): string | undefined {
  return typeof value === "string" ? value : value?.[dialect]
}

const DEFAULTS: Partial<Record<SQLDialect, string>> = { pg: "default", sqlite: "BINARY" }

/** Whether two names are one collation; a column without one has the default. PostgreSQL alone reads the case of a name. */
export function sameCollation(
  a: string | undefined,
  b: string | undefined,
  dialect: SQLDialect,
): boolean {
  const own = (name: string | undefined): string | undefined => {
    const text = name ?? DEFAULTS[dialect]
    return dialect === "pg" ? text : text?.toLowerCase()
  }
  return own(a) === own(b)
}

const TEXT_TYPE =
  /^(?:n?(?:var)?char(?:\((?:\d+|max)\))?|(?:tiny|medium|long)?text|citext)(?:\[\])*$/i

export const isTextType = (dataType: string): boolean => TEXT_TYPE.test(dataType)
