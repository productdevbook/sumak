import { isNode, nodesOf } from "./node-tree.ts"
import type { TreeNode } from "./node-tree.ts"

/** A table or a view the statement reaches, by its oid. */
export interface Relation {
  /** The columns by number. */
  readonly columns: ReadonlyMap<string, { readonly name: string; readonly notNull: boolean }>
  /** The query of a view. */
  readonly query: TreeNode | undefined
}

export type Relations = ReadonlyMap<string, Relation>

export interface SourceColumn {
  readonly relation: string
  readonly name: string
}

/** A query and the ones around it: a column reference may point to any of them. */
export interface Scope {
  readonly query: TreeNode
  readonly parent?: Scope
}

/** A field that holds one word. */
export function textOf(node: TreeNode, field: string): string | undefined {
  const value = node.fields.get(field)
  return typeof value === "string" ? value : undefined
}

const SELECT = "1"

/** The result columns of a query: its select list, or the RETURNING list of a write. */
export function outputsOf(query: TreeNode): readonly TreeNode[] {
  const list = textOf(query, "commandType") === SELECT ? "targetList" : "returningList"
  return nodesOf(query.fields.get(list)).filter((entry) => textOf(entry, "resjunk") !== "true")
}

export function outputAt(query: TreeNode, at: string): TreeNode | undefined {
  return outputsOf(query).find((entry) => textOf(entry, "resno") === at)
}

/** The table column an output reads unchanged, followed through views. */
export function sourceOfOutput(
  query: TreeNode,
  entry: TreeNode,
  relations: Relations,
): SourceColumn | undefined {
  if (isNode(query.fields.get("setOperations"))) return undefined
  const relation = textOf(entry, "resorigtbl")
  const column = textOf(entry, "resorigcol")
  if (relation === undefined || column === undefined) return undefined
  const found = relations.get(relation)
  if (found === undefined) return undefined
  if (found.query === undefined) {
    const name = found.columns.get(column)?.name
    return name === undefined ? undefined : { relation, name }
  }
  const inner = outputAt(found.query, column)
  return inner === undefined ? undefined : sourceOfOutput(found.query, inner, relations)
}
