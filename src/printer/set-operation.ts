import type { CTENode, SelectNode, SetOperation } from "../ast/nodes.ts"
import { SumakError } from "../errors.ts"
import type { SetOperator } from "../types.ts"

export function hasPagination(query: SelectNode): boolean {
  return query.orderBy.length > 0 || query.limit !== undefined || query.offset !== undefined
}

/** Operations from the first applied to the last. */
export function setOperations(node: SelectNode): SetOperation[] {
  const list: SetOperation[] = []
  for (let op = node.setOp; op; op = op.left) list.unshift(op)
  return list
}

/** INTERSECT binds tighter than UNION and EXCEPT; a left operand is grouped whenever the level changes. */
export function setOperatorLevel(op: SetOperator): number {
  return op.startsWith("INTERSECT") ? 2 : 1
}

export function withoutCtes(node: SelectNode): SelectNode {
  if (node.ctes.length === 0 && !node.setOp) return node
  const copy: SelectNode = { ...node, ctes: [] }
  if (node.setOp) copy.setOp = stripOperation(node.setOp)
  return copy
}

function stripOperation(op: SetOperation): SetOperation {
  const query = withoutCtes(op.query)
  return op.left ? { ...op, query, left: stripOperation(op.left) } : { ...op, query }
}

/**
 * The WITH list a compound query prints once, in front of everything: its own CTEs followed by
 * those of every operand. A name defined twice must define the same query.
 */
export function collectSetOperationCtes(node: SelectNode): CTENode[] {
  const found = new Map<string, { cte: CTENode; operand: number }>()
  const ordered: CTENode[] = []
  let operand = 0
  const visit = (query: SelectNode): void => {
    operand++
    const at = operand
    for (const cte of query.ctes) {
      const seen = found.get(cte.name)
      if (!seen) {
        found.set(cte.name, { cte, operand: at })
        ordered.push(cte)
      } else if (
        seen.cte !== cte &&
        JSON.stringify([seen.cte.query, seen.cte.recursive]) !==
          JSON.stringify([cte.query, cte.recursive])
      ) {
        throw new SumakError(
          `The WITH name "${cte.name}" is defined with different queries by operand ${seen.operand} and operand ${at} of a set operation; rename one of them.`,
        )
      }
    }
    for (const op of setOperations(query)) visit(op.query)
  }
  visit(node)
  return ordered
}
