import type { CreateVirtualTableNode, FillVirtualTableNode } from "../ast/ddl-nodes.ts"
import { unsupportedForm } from "../dialect/features.ts"
import type { DialectLike } from "../dialect/types.ts"
import { quoteIdentifier } from "../utils/identifier.ts"
import { quoteStringLiteral } from "../utils/security.ts"

const name = (text: string): string => quoteIdentifier(text, "sqlite")
const value = (text: string): string => quoteStringLiteral(text, "sqlite")

export function printVirtualTable(
  node: CreateVirtualTableNode | FillVirtualTableNode,
  info: DialectLike,
): string {
  const engine = typeof info === "string" ? info : info.engine
  if (engine !== "sqlite") throw unsupportedForm(info, "an FTS5 table", ["sqlite"])
  return node.type === "create_virtual_table" ? printCreate(node) : printFill(node)
}

function printCreate({ table, ifNotExists, columns, options }: CreateVirtualTableNode): string {
  const { content, contentRowid, unindexed = [], tokenize, prefix = [], detail } = options
  const args = [
    ...columns.map((c) => (unindexed.includes(c) ? `${name(c)} UNINDEXED` : name(c))),
    ...(content === undefined ? [] : [`content=${value(content)}`]),
    ...(content === undefined || contentRowid === undefined
      ? []
      : [`content_rowid=${value(contentRowid)}`]),
    ...(tokenize === undefined ? [] : [`tokenize=${value(tokenize)}`]),
    ...(prefix.length === 0 ? [] : [`prefix=${value(prefix.join(" "))}`]),
    ...(detail === undefined || detail === "full" ? [] : [`detail=${detail}`]),
    ...(options.columnsize === false ? ["columnsize=0"] : []),
  ]
  return `CREATE VIRTUAL TABLE ${ifNotExists ? "IF NOT EXISTS " : ""}${name(table.name)} USING fts5(${args.join(", ")})`
}

function printFill({ table, from, columns = [] }: FillVirtualTableNode): string {
  const into = name(table.name)
  if (from === undefined) return `INSERT INTO ${into} (${into}) VALUES ('rebuild')`
  const written = ["rowid", ...columns.map((c) => name(c.name))].join(", ")
  const read = ["rowid", ...columns.map((c) => name(c.source ?? c.name))].join(", ")
  return `INSERT INTO ${into} (${written}) SELECT ${read} FROM ${name(from.name)}`
}
