export type SQLDialect = "pg" | "mysql" | "sqlite" | "mssql"

/**
 * The database type of the column a parameter is compared with or written to. The printer fills it
 * for SQL Server only, where a driver that knows the type binds the parameter exactly instead of
 * letting the server convert it.
 */
export type ParamType =
  | { readonly kind: "varchar" | "char"; readonly length: number }
  | { readonly kind: "datetime2" }
  | { readonly kind: "bigint" }
  | { readonly kind: "decimal"; readonly precision: number; readonly scale: number }
  | { readonly kind: "varbinary" }

export interface CompiledQuery {
  sql: string
  params: readonly unknown[]
  /** Parallel to `params`; `undefined` where the column is not known. Absent when nothing is typed. */
  paramTypes?: readonly (ParamType | undefined)[]
}

export type Primitive = string | number | boolean | null

export type OrderDirection = "ASC" | "DESC"

export type JoinType = "INNER" | "LEFT" | "RIGHT" | "FULL" | "CROSS"

export type SetOperator =
  | "UNION"
  | "UNION ALL"
  | "INTERSECT"
  | "INTERSECT ALL"
  | "EXCEPT"
  | "EXCEPT ALL"

export interface DialectConfig {
  name: SQLDialect
  quoteIdentifier(name: string): string
  formatParam(index: number): string
}
