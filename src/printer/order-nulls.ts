import type {
  ExpressionNode,
  FrameSpec,
  NamedWindow,
  OrderByNode,
  SelectNode,
} from "../ast/nodes.ts"
import { unsupportedForm } from "../dialect/features.ts"
import type { Engine } from "../dialect/version.ts"
import { InvalidQueryError } from "../errors.ts"
import type { UnsupportedDialectFeatureError } from "../errors.ts"

/**
 * MySQL, MariaDB and SQL Server sort NULL as the smallest value, so `ASC NULLS FIRST` and
 * `DESC NULLS LAST` are what they do anyway; the other two positions need a key in front.
 *
 * @internal
 */
export function needsNullKey(key: OrderByNode): boolean {
  return key.nulls !== undefined && key.nulls === (key.direction === "DESC" ? "FIRST" : "LAST")
}

/** The name an output column has and its expression without the alias. @internal */
export function outputOf(
  column: ExpressionNode,
): { readonly name: string; readonly expr: ExpressionNode } | undefined {
  switch (column.type) {
    case "column_ref":
      return { name: column.alias ?? column.column, expr: { ...column, alias: undefined } }
    case "aliased_expr":
      return { name: column.alias, expr: column.expr }
    case "function_call":
    case "window_function":
    case "json_access":
    case "date_interval":
    case "full_text_search":
      return column.alias === undefined
        ? undefined
        : { name: column.alias, expr: { ...column, alias: undefined } }
    default:
      return undefined
  }
}

/**
 * A key that is a bare name means the output column of that name. Inside an expression the engines
 * read it as a table column, so the output's own expression takes its place.
 *
 * @internal
 */
export function resolveOutputKey(
  key: ExpressionNode,
  columns: readonly ExpressionNode[],
): ExpressionNode {
  if (key.type !== "column_ref" || key.table !== undefined) return key
  const found = columns.map(outputOf).filter((out) => out?.name === key.column)
  if (found.length > 1) {
    throw new InvalidQueryError(
      `ORDER BY ${JSON.stringify(key.column)} is ambiguous: ${found.length} output columns have that name.`,
    )
  }
  return found[0]?.expr ?? key
}

/** The SELECT with its emulated NULLS keys ready to stand inside an expression. @internal */
export function withResolvedNullKeys(node: SelectNode): SelectNode {
  if (node.setOp || !node.orderBy.some(needsNullKey)) return node
  return {
    ...node,
    orderBy: node.orderBy.map((key) =>
      needsNullKey(key) ? { ...key, expr: resolveOutputKey(key.expr, node.columns) } : key,
    ),
  }
}

/**
 * A RANGE frame with an offset is measured on its single sort key, and the emulation adds one.
 *
 * @internal
 */
export function assertFrameKeys(
  orderBy: readonly OrderByNode[],
  frame: FrameSpec | undefined,
  dialect: Engine,
): void {
  if (frame?.kind !== "RANGE" || !orderBy.some(needsNullKey)) return
  if ([frame.start, frame.end].some((b) => b?.type === "preceding" || b?.type === "following")) {
    throw unsupportedForm(
      dialect,
      "NULLS FIRST/LAST in a RANGE frame with an offset (it is printed as a second sort key, and such a frame takes one)",
      ["pg", "sqlite"],
    )
  }
}

/** The same check for the WINDOW clause, where a window may take its order from another. @internal */
export function assertNamedFrameKeys(windows: readonly NamedWindow[], dialect: Engine): void {
  const byName = new Map(windows.map((w) => [w.name, w]))
  for (const window of windows) {
    let source: NamedWindow | undefined = window
    const seen = new Set<NamedWindow>()
    while (source !== undefined && source.orderBy.length === 0 && !seen.has(source)) {
      seen.add(source)
      source = source.baseName === undefined ? undefined : byName.get(source.baseName)
    }
    assertFrameKeys(source?.orderBy ?? [], window.frame, dialect)
  }
}

/** @internal */
export function ordinalNullKey(dialect: Engine): UnsupportedDialectFeatureError {
  return unsupportedForm(
    dialect,
    "NULLS FIRST/LAST on a column position (inside an expression a number is a value; sort by the column)",
    ["pg", "sqlite"],
  )
}
