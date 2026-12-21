import type { CTENode, SelectNode, SetOperation } from "../ast/nodes.ts"
import { ConflictingClausesError } from "../errors.ts"
import type { SetOperator } from "../types.ts"

/** @internal */
export function hasPagination(query: SelectNode): boolean {
  return query.orderBy.length > 0 || query.limit !== undefined || query.offset !== undefined
}

/**
 * True when the query prints TOP or OFFSET on SQL Server; `.offset(0)` alone prints neither.
 *
 * @internal
 */
export function cutsRows(query: SelectNode): boolean {
  if (query.limit !== undefined) return true
  return (
    query.offset !== undefined && !(query.offset.type === "literal" && query.offset.value === 0)
  )
}

/** @internal */
export function hasDistinctOn(query: SelectNode): boolean {
  return query.distinctOn !== undefined && query.distinctOn.length > 0
}

/**
 * Operations from the first applied to the last.
 *
 * @internal
 */
export function setOperations(node: SelectNode): SetOperation[] {
  const list: SetOperation[] = []
  for (let op = node.setOp; op; op = op.left) list.unshift(op)
  return list
}

/**
 * INTERSECT binds tighter than UNION and EXCEPT; a left operand is grouped whenever the level changes.
 *
 * @internal
 */
export function setOperatorLevel(op: SetOperator): number {
  return op.startsWith("INTERSECT") ? 2 : 1
}

/** @internal */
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

const STATEMENTS: ReadonlySet<unknown> = new Set(["select", "insert", "update", "delete", "merge"])

/** What a CTE prints, as text: a label or a cross-tenant reason inside it is not part of it. */
function definitionOf(cte: CTENode): string {
  return JSON.stringify(
    [cte.query, cte.recursive],
    function (this: { readonly type?: unknown }, key: string, value: unknown): unknown {
      const told = key === "label" || key === "crossTenantReason"
      return told && STATEMENTS.has(this.type) ? undefined : value
    },
  )
}

/**
 * The WITH list a compound query prints once, in front of everything: its own CTEs followed by
 * those of every operand. A name defined twice must define the same query.
 *
 * @internal
 */
export function collectSetOperationCtes(node: SelectNode): CTENode[] {
  const operands: { defines: Set<string>; reads: Set<string> }[] = []
  const found = new Map<string, { cte: CTENode; operand: number }>()
  const ordered: CTENode[] = []
  let operand = 0
  const visit = (query: SelectNode): void => {
    operand++
    const at = operand
    operands.push({ defines: new Set(query.ctes.map((c) => c.name)), reads: tablesRead(query) })
    for (const cte of query.ctes) {
      const seen = found.get(cte.name)
      if (!seen) {
        found.set(cte.name, { cte, operand: at })
        ordered.push(cte)
      } else if (seen.cte !== cte && definitionOf(seen.cte) !== definitionOf(cte)) {
        throw new ConflictingClausesError(
          `The WITH name "${cte.name}" is defined with different queries by operand ${seen.operand} and operand ${at} of a set operation; rename one of them.`,
        )
      }
    }
    for (const op of setOperations(query)) visit(op.query)
  }
  visit(node)
  operands.forEach((owner, i) => {
    for (const name of owner.defines) {
      const j = operands.findIndex((o, k) => k !== i && !o.defines.has(name) && o.reads.has(name))
      if (j !== -1) {
        throw new ConflictingClausesError(
          `the CTE "${name}" of operand ${i + 1} would shadow table "${name}" read by operand ${j + 1}; rename the CTE`,
        )
      }
    }
  })
  return ordered
}

function tablesRead(query: SelectNode): Set<string> {
  const names = new Set<string>()
  const scan = (value: unknown, top: boolean): void => {
    if (Array.isArray(value)) {
      for (const item of value) scan(item, false)
    } else if (value !== null && typeof value === "object") {
      const record = value as Record<string, unknown>
      if (record.type === "table_ref" && typeof record.name === "string" && !record.schema) {
        names.add(record.name)
      }
      for (const [key, child] of Object.entries(record)) {
        if (!(top && key === "setOp")) scan(child, false)
      }
    }
  }
  scan(query, true)
  return names
}
