import type {
  ColumnRefNode,
  DeleteNode,
  ExpressionNode,
  JoinNode,
  SelectNode,
  SourceNode,
  StarNode,
  TableRefNode,
  UpdateNode,
} from "../ast/nodes.ts"
import { ASTWalker } from "../ast/walker.ts"
import { unsupportedForm } from "../dialect/features.ts"
import { InvalidNodeError, InvalidQueryError } from "../errors.ts"
import type { SQLDialect } from "../types.ts"

/** The name of the CTE that holds the rows a limited UPDATE or DELETE changes. @internal */
export const LIMITED_ROWS = "sumak_rows"

type Limited = Pick<UpdateNode, "orderBy" | "limit" | "joins" | "ctes" | "primaryKey"> & {
  readonly type: "update" | "delete"
}

/** @internal */
export function nameOf(source: SourceNode): string | undefined {
  return source.type === "table_ref" ? (source.alias ?? source.name) : source.alias
}

/** The first source as a CROSS join in front of the others. @internal */
export function sourceJoins(
  first: SourceNode | undefined,
  joins: readonly JoinNode[],
): readonly JoinNode[] {
  return first === undefined ? joins : [{ type: "join", joinType: "CROSS", table: first }, ...joins]
}

/** @internal */
export function conjunction(
  left: ExpressionNode | undefined,
  right: ExpressionNode | undefined,
): ExpressionNode | undefined {
  if (left === undefined || right === undefined) return left ?? right
  return { type: "binary_op", op: "AND", left, right }
}

/** A raw predicate may hold an OR, so it gets parentheses before an AND. @internal */
export function grouped(node: ExpressionNode): ExpressionNode {
  return node.type === "raw" ? { ...node, sql: `(${node.sql})` } : node
}

class Refs extends ASTWalker {
  readonly #each: (ref: ColumnRefNode | StarNode, nested: boolean) => ExpressionNode
  readonly #shadowed: Set<string>[] = []

  constructor(each: (ref: ColumnRefNode | StarNode, nested: boolean) => ExpressionNode) {
    super()
    this.#each = each
  }

  override visitSelect(node: SelectNode): SelectNode {
    const names = [node.from, ...node.joins.map((j) => j.table)].flatMap((s) =>
      s === undefined ? [] : [s.type === "table_ref" ? (s.alias ?? s.name) : (s.alias ?? "")],
    )
    this.#shadowed.push(new Set(names))
    try {
      return super.visitSelect(node)
    } finally {
      this.#shadowed.pop()
    }
  }

  override visitExpression(expr: ExpressionNode): ExpressionNode {
    if (expr.type !== "column_ref" && expr.type !== "star") return super.visitExpression(expr)
    if (expr.table !== undefined && this.#shadowed.some((names) => names.has(expr.table!))) {
      return expr
    }
    return this.#each(expr, this.#shadowed.length > 0)
  }
}

/**
 * Moves the ON of every INNER join of a DELETE into one predicate and returns the plain sources.
 * An unqualified column would bind to another table in its new place, so it throws.
 *
 * @internal
 */
export function movedJoins(
  node: DeleteNode,
  dialect: SQLDialect,
): { first: SourceNode; rest: JoinNode[]; on: ExpressionNode | undefined } {
  const sources: SourceNode[] = node.using === undefined ? [] : [node.using]
  let on: ExpressionNode | undefined
  for (const join of node.joins) {
    if (join.lateral || (join.joinType !== "INNER" && join.joinType !== "CROSS")) {
      throw unsupportedForm(
        dialect,
        `${join.joinType} JOIN in DELETE (only an inner join can move into the predicate; use where() with notExists())`,
        ["mysql", "mariadb", "mssql"],
      )
    }
    sources.push(join.table)
    if (join.on) {
      assertQualified(join.on)
      on = conjunction(on, join.on)
    }
  }
  return {
    first: sources[0]!,
    rest: sources.slice(1).map((table) => ({ type: "join", joinType: "CROSS", table })),
    on,
  }
}

/** @internal */
export function assertQualified(predicate: ExpressionNode): void {
  new Refs((ref, nested) => {
    if (ref.type === "column_ref" && ref.table === undefined && !nested) {
      throw new InvalidQueryError(
        `"${ref.column}" has no table in the condition of a DELETE with several tables: read it from the callback, or name it column("${ref.column}", "table").`,
      )
    }
    return ref
  }).visitExpression(predicate)
}

/** SQLite returns columns of the changed table only. @internal */
export function assertReturnsTarget(
  returning: readonly ExpressionNode[],
  target: TableRefNode,
  sources: readonly SourceNode[],
): void {
  const names = new Set(sources.map(nameOf))
  names.delete(nameOf(target))
  const refs = new Refs((ref) => {
    if (ref.table !== undefined && names.has(ref.table)) {
      throw unsupportedForm(
        "sqlite",
        `RETURNING a column of "${ref.table}" (SQLite returns columns of the changed table only)`,
        ["pg"],
      )
    }
    return ref
  })
  for (const expr of returning) refs.visitExpression(expr)
}

/**
 * True when the statement has ORDER BY or LIMIT; throws for the shapes the CTE form cannot hold.
 *
 * @internal
 */
export function isLimited(
  node: Limited,
  source: SourceNode | undefined,
  dialect: SQLDialect,
): boolean {
  const ordered = node.orderBy !== undefined && node.orderBy.length > 0
  if (!node.limit && !ordered) return false
  const verb = node.type.toUpperCase()
  if (!node.limit) {
    throw unsupportedForm(
      dialect,
      `${verb} with ORDER BY and no LIMIT (the order has no effect without a limit; add .limit(n))`,
      ["mysql", "mariadb"],
    )
  }
  if (source !== undefined || node.joins.length > 0) {
    throw unsupportedForm(
      dialect,
      `${verb} with ORDER BY / LIMIT and other tables (move the other tables into a subquery in where())`,
    )
  }
  if (node.ctes.some((c) => c.name.toLowerCase() === LIMITED_ROWS)) {
    throw new InvalidQueryError(
      `"${LIMITED_ROWS}" is the name of the CTE that a limited ${verb} prints: rename yours.`,
    )
  }
  return true
}

/** @internal */
export function limitedKey(node: Limited, dialect: SQLDialect): readonly string[] {
  const verb = node.type.toUpperCase()
  if (node.primaryKey === undefined) {
    throw new InvalidNodeError(
      `A limited ${verb} on ${dialect} needs the table's primary key in \`primaryKey\`.`,
    )
  }
  if (node.primaryKey.length === 0) {
    throw unsupportedForm(
      dialect,
      `${verb} with ORDER BY / LIMIT on a table without a primary key (declare it in the schema)`,
      ["mysql", "mariadb"],
    )
  }
  return node.primaryKey
}

/** Reads the target through the CTE of a limited statement. @internal */
export function throughRows(expr: ExpressionNode, target: TableRefNode): ExpressionNode {
  const name = nameOf(target)
  return new Refs((ref, nested) =>
    ref.table === name ? { ...ref, table: nested ? LIMITED_ROWS : undefined } : ref,
  ).visitExpression(expr)
}
