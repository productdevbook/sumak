import type { ASTNode } from "../ast/nodes.ts"
import { ParameterLimitError } from "../errors.ts"
import type { SQLDialect } from "../types.ts"
import { quoteIdentifier } from "./identifier.ts"

/** `maxRowsPerValues` of each dialect, for code that knows a dialect by name only. @internal */
export const MAX_ROWS: Readonly<Record<SQLDialect, number | null>> = {
  pg: null,
  mysql: null,
  sqlite: null,
  mssql: 1000,
}

const SPLIT = "Split the rows into several inserts"

function label(node: ASTNode, dialect: SQLDialect): string {
  switch (node.type) {
    case "insert":
      return `${node.insertMode ?? "INSERT"} INTO ${quoteIdentifier(node.table.name, dialect)}`
    case "update":
      return `UPDATE ${quoteIdentifier(node.table.name, dialect)}`
    case "delete":
      return `DELETE FROM ${quoteIdentifier(node.table.name, dialect)}`
    case "merge":
      return `MERGE INTO ${quoteIdentifier(node.target.name, dialect)}`
    case "select":
      return "SELECT"
    default:
      return "This statement"
  }
}

export function assertParameterCount(
  count: number,
  limit: number,
  node: ASTNode,
  dialect: SQLDialect,
): never {
  throw new ParameterLimitError({
    dialect,
    limit,
    count,
    kind: "parameters",
    message: `${label(node, dialect)} binds ${count} parameters; ${dialect} allows ${limit}. ${
      node.type === "insert" ? SPLIT : "Split it into smaller statements"
    }`,
  })
}

/** Called before the rows are printed: SQL Server accepts 1000 rows in one `INSERT … VALUES`. */
export function assertValuesRows(
  rows: number,
  node: ASTNode & { type: "insert" },
  dialect: SQLDialect,
): void {
  const limit = MAX_ROWS[dialect]
  if (limit === null || rows <= limit) return
  throw new ParameterLimitError({
    dialect,
    limit,
    count: rows,
    kind: "rows",
    message: `${label(node, dialect)} has ${rows} VALUES rows; ${dialect} allows ${limit}. ${SPLIT}`,
  })
}
