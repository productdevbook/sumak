import { col, param, star } from "../../src/ast/expression.ts"
import type {
  DeleteNode,
  ExpressionNode,
  InsertNode,
  MergeNode,
  SelectNode,
  SubqueryNode,
  TableRefNode,
  UpdateNode,
} from "../../src/ast/nodes.ts"
import { createSelectNode, tableRef } from "../../src/ast/nodes.ts"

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

export function createMergeNode(
  target: TableRefNode,
  source: TableRefNode | SubqueryNode,
  sourceAlias: string,
  on: ExpressionNode,
): MergeNode {
  return {
    type: "merge",
    target,
    source,
    sourceAlias,
    on,
    whens: [],
    returning: [],
    ctes: [],
  }
}

export function createInsertNode(table: TableRefNode): InsertNode {
  return {
    type: "insert",
    table,
    columns: [],
    values: [],
    returning: [],
    ctes: [],
  }
}

export function createUpdateNode(table: TableRefNode): UpdateNode {
  return {
    type: "update",
    table,
    set: [],
    returning: [],
    joins: [],
    ctes: [],
  }
}

export function createDeleteNode(table: TableRefNode): DeleteNode {
  return {
    type: "delete",
    table,
    returning: [],
    ctes: [],
    joins: [],
  }
}
