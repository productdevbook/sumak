import { UnsupportedDialectFeatureError } from "../errors.ts"
import type { SQLDialect } from "../types.ts"

export function quoteIdentifier(name: string, dialect: SQLDialect): string {
  switch (dialect) {
    case "pg":
    case "sqlite":
      return `"${name.replaceAll('"', '""')}"`
    case "mysql":
      return `\`${name.replaceAll("`", "``")}\``
    case "mssql":
      return `[${name.replaceAll("]", "]]")}]`
  }
}

export function quoteTableRef(
  name: string,
  dialect: SQLDialect,
  schema?: string,
  catalog?: string,
): string {
  if (catalog !== undefined) {
    if (dialect === "mssql") {
      return `${quoteIdentifier(catalog, dialect)}.${quoteIdentifier(schema || "dbo", dialect)}.${quoteIdentifier(name, dialect)}`
    }
    if (dialect === "mysql" && !schema) {
      return `${quoteIdentifier(catalog, dialect)}.${quoteIdentifier(name, dialect)}`
    }
    throw new UnsupportedDialectFeatureError(
      dialect,
      dialect === "mysql"
        ? "a catalog together with a schema (MySQL has two name parts)"
        : "a table in another database (catalog)",
    )
  }
  if (schema) {
    return `${quoteIdentifier(schema, dialect)}.${quoteIdentifier(name, dialect)}`
  }
  return quoteIdentifier(name, dialect)
}
