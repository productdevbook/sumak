import type {
  ASTNode,
  CTENode,
  DeleteNode,
  ExpressionNode,
  InsertNode,
  JsonFromNode,
  MergeNode,
  SelectNode,
  UpdateNode,
} from "../ast/nodes.ts"
import { ASTWalker } from "../ast/walker.ts"
import { InvalidQueryError } from "../errors.ts"
import type { SQLDialect } from "../types.ts"
import { inNestedStatement } from "../utils/nested-statement.ts"
import { NO_FRAME, OutputTags, removesDuplicates } from "./output-tags.ts"
import type { Frame } from "./output-tags.ts"
import type { CodecTables } from "./param-codecs.ts"
import { statementRefs } from "./scope-resolve.ts"

class JsonQueries extends ASTWalker {
  readonly #tags: OutputTags
  readonly #placed = new WeakSet<JsonFromNode>()
  #frame: Frame = NO_FRAME

  constructor(tables: CodecTables, dialect: SQLDialect, mariadb: boolean) {
    super()
    this.#tags = new OutputTags(tables, dialect, mariadb)
  }

  #within<N extends ASTNode & { readonly ctes: readonly CTENode[] }>(node: N, visit: () => N): N {
    const outer = this.#frame
    this.#frame = this.#tags.frame(node, statementRefs(node), outer)
    try {
      return visit()
    } finally {
      this.#frame = outer
    }
  }

  override visitSelect(node: SelectNode): SelectNode {
    for (const item of node.columns) {
      if (item.type === "aliased_expr" && item.expr.type === "json_from")
        this.#placed.add(item.expr)
    }
    if (node.distinct || node.distinctOn !== undefined || removesDuplicates(node.setOp)) {
      for (const [name, tag] of this.#tags.select(node, this.#frame).tags) {
        if (tag.nested !== undefined) {
          throw new InvalidQueryError(
            `"${name}" is JSON, which cannot be compared: a query that removes duplicate rows cannot select it`,
          )
        }
      }
    }
    return this.#within(node, () => super.visitSelect(node))
  }

  override visitInsert(node: InsertNode): InsertNode {
    return this.#within(node, () => super.visitInsert(node))
  }

  override visitUpdate(node: UpdateNode): UpdateNode {
    return this.#within(node, () => super.visitUpdate(node))
  }

  override visitDelete(node: DeleteNode): DeleteNode {
    return this.#within(node, () => super.visitDelete(node))
  }

  override visitMerge(node: MergeNode): MergeNode {
    return this.#within(node, () => super.visitMerge(node))
  }

  override visitExpression(expr: ExpressionNode): ExpressionNode {
    if (expr.type !== "json_from") return super.visitExpression(expr)
    if (!this.#placed.has(expr)) {
      throw new InvalidQueryError(
        `${expr.kind === "array" ? "jsonArrayFrom" : "jsonObjectFrom"}() is allowed only as an item of a select list`,
      )
    }
    const { columns, outputs } = this.#tags.json(expr.query, this.#frame)
    const query = this.visitSelect({ ...expr.query, columns: [...columns] })
    return Object.freeze({
      ...expr,
      query,
      outputs: outputs.map(({ name, shape }) => ({ name, shape })),
    })
  }
}

/**
 * Checks where each `json_from` stands and what it selects, writes out its `*`, and records how
 * every output goes into JSON. Runs while columns still have their schema keys.
 */
export function resolveJsonQueries<N extends ASTNode>(
  node: N,
  tables: CodecTables,
  dialect: SQLDialect,
  mariadb: boolean,
): N {
  if (inNestedStatement()) {
    throw new InvalidQueryError(
      "a view cannot select jsonArrayFrom() or jsonObjectFrom(): the rows of a view are not decoded",
    )
  }
  return new JsonQueries(tables, dialect, mariadb).visitNode(node) as N
}
