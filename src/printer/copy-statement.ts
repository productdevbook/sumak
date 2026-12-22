import type { InsertNode } from "../ast/nodes.ts"
import { quoteIdentifier } from "../utils/identifier.ts"

/** `COPY … FROM STDIN` for the table and the columns of `node`, in the text format. */
export function printCopy(node: InsertNode): string {
  const { catalog, schema, name } = node.table
  const table = [catalog, schema, name]
    .filter((part) => part !== undefined)
    .map((part) => quoteIdentifier(part, "pg"))
  const columns = node.columns.map((column) => quoteIdentifier(column, "pg"))
  return `COPY ${table.join(".")} (${columns.join(", ")}) FROM STDIN`
}
