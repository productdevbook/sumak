import { col, param, star } from "../../src/ast/expression.ts"
import type { DeleteNode, InsertNode, SelectNode, UpdateNode } from "../../src/ast/nodes.ts"
import {
  createDeleteNode,
  createInsertNode,
  createSelectNode,
  createUpdateNode,
  tableRef,
} from "../../src/ast/nodes.ts"

/** SELECT of plain columns, or of * when none are given. */
export function selectNode(table: string, ...columns: string[]): SelectNode {
  return {
    ...createSelectNode(),
    columns: columns.length > 0 ? columns.map((c) => col(c)) : [star()],
    from: tableRef(table),
  }
}

/** One-row INSERT with every value bound as a parameter. */
export function insertNode(table: string, columns: string[], ...values: unknown[]): InsertNode {
  return {
    ...createInsertNode(tableRef(table)),
    columns,
    values: [values.map((v, i) => param(i, v))],
  }
}

export function updateNode(table: string): UpdateNode {
  return createUpdateNode(tableRef(table))
}

export function deleteNode(table: string): DeleteNode {
  return createDeleteNode(tableRef(table))
}
