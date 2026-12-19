import type {
  ASTNode,
  ColumnRefNode,
  DeleteNode,
  ExpressionNode,
  InsertNode,
  JoinNode,
  MergeNode,
  ParamNode,
  SelectNode,
  TableRefNode,
  UpdateNode,
} from "../ast/nodes.ts"
import { ASTWalker } from "../ast/walker.ts"
import { jsonCodec } from "../schema/codec.ts"
import type { ColumnBuilder } from "../schema/column.ts"

type Columns = Readonly<Record<string, ColumnBuilder<any, any, any>>>

/** The tables of a schema as far as parameter codecs need them. */
export type CodecTables = Readonly<Record<string, { readonly columns: Columns }>>

interface Source {
  readonly table: string
  readonly columns: Columns
}

interface Scope {
  readonly sources: Map<string, Source>
  opaque: boolean
}

const COMPARISONS: ReadonlySet<string> = new Set(["=", "!=", "<>", ">", ">=", "<", "<="])

class Annotate extends ASTWalker {
  readonly #tables: CodecTables
  readonly #scopes: Scope[] = []

  constructor(tables: CodecTables) {
    super()
    this.#tables = tables
  }

  #scopeOf(
    refs: readonly (TableRefNode | JoinNode["table"] | SelectNode["from"] | undefined)[],
    hidden: ReadonlySet<string>,
  ): Scope {
    const scope: Scope = { sources: new Map(), opaque: false }
    for (const ref of refs) {
      if (ref === undefined) continue
      if (ref.type !== "table_ref") {
        scope.opaque = true
        continue
      }
      const key = ref.schema ? `${ref.schema}.${ref.name}` : ref.name
      const found =
        !hidden.has(ref.name) && Object.hasOwn(this.#tables, key) ? this.#tables[key] : undefined
      if (found === undefined) scope.opaque = true
      else scope.sources.set(ref.alias ?? ref.name, { table: ref.name, columns: found.columns })
    }
    return scope
  }

  #within<N>(scope: Scope, visit: () => N): N {
    this.#scopes.push(scope)
    try {
      return visit()
    } finally {
      this.#scopes.pop()
    }
  }

  override visitSelect(node: SelectNode): SelectNode {
    const hidden = new Set(node.ctes.map((c) => c.name))
    const scope = this.#scopeOf([node.from, ...node.joins.map((j) => j.table)], hidden)
    return this.#within(scope, () => super.visitSelect(node))
  }

  override visitUpdate(node: UpdateNode): UpdateNode {
    const scope = this.#scopeOf(
      [node.table, node.from, ...node.joins.map((j) => j.table)],
      new Set(node.ctes.map((c) => c.name)),
    )
    return this.#within(scope, () => super.visitUpdate(node))
  }

  override visitDelete(node: DeleteNode): DeleteNode {
    const scope = this.#scopeOf(
      [node.table, node.using, ...node.joins.map((j) => j.table)],
      new Set(node.ctes.map((c) => c.name)),
    )
    return this.#within(scope, () => super.visitDelete(node))
  }

  override visitInsert(node: InsertNode): InsertNode {
    const scope = this.#scopeOf([node.table], new Set(node.ctes.map((c) => c.name)))
    return this.#within(scope, () => super.visitInsert(node))
  }

  override visitMerge(node: MergeNode): MergeNode {
    const scope = this.#scopeOf([node.target, node.source], new Set(node.ctes.map((c) => c.name)))
    if (node.source.type === "table_ref") {
      const source = scope.sources.get(node.source.alias ?? node.source.name)
      if (source !== undefined) scope.sources.set(node.sourceAlias, source)
    }
    return this.#within(scope, () => super.visitMerge(node))
  }

  #columnOf(
    ref: ColumnRefNode,
  ): { codec: NonNullable<ParamNode["codec"]>; label: string } | undefined {
    for (let i = this.#scopes.length - 1; i >= 0; i--) {
      const scope = this.#scopes[i]!
      let source: Source | undefined
      if (ref.table !== undefined) {
        source = scope.sources.get(ref.table)
        if (source === undefined) {
          if (scope.opaque) return undefined
          continue
        }
      } else {
        const owners = [...scope.sources.values()].filter((s) =>
          Object.hasOwn(s.columns, ref.column),
        )
        if (owners.length > 1 || (owners.length === 1 && scope.opaque)) return undefined
        source = owners[0]
        if (source === undefined) {
          if (scope.opaque) return undefined
          continue
        }
      }
      if (!Object.hasOwn(source.columns, ref.column)) return undefined
      const codec = source.columns[ref.column]!._def.codec
      return codec === undefined ? undefined : { codec, label: `${source.table}.${ref.column}` }
    }
    return undefined
  }

  #annotated(operand: ExpressionNode, against: ExpressionNode): ExpressionNode {
    if (operand.type !== "param" || operand.codec !== undefined || operand.value === null) {
      return operand
    }
    if (against.type !== "column_ref") return operand
    const found = this.#columnOf(against)
    if (found === undefined || found.codec === jsonCodec) return operand
    return Object.freeze({ ...operand, codec: found.codec, column: found.label })
  }

  override visitExpression(expr: ExpressionNode): ExpressionNode {
    const visited = super.visitExpression(expr)
    switch (visited.type) {
      case "binary_op": {
        if (!COMPARISONS.has(visited.op)) return visited
        const right = this.#annotated(visited.right, visited.left)
        const left = this.#annotated(visited.left, visited.right)
        if (right === visited.right && left === visited.left) return visited
        return Object.freeze({ ...visited, left, right })
      }
      case "between": {
        const low = this.#annotated(visited.low, visited.expr)
        const high = this.#annotated(visited.high, visited.expr)
        if (low === visited.low && high === visited.high) return visited
        return Object.freeze({ ...visited, low, high })
      }
      case "in": {
        if (!Array.isArray(visited.values)) return visited
        let changed = false
        const values = (visited.values as ExpressionNode[]).map((v) => {
          const next = this.#annotated(v, visited.expr)
          if (next !== v) changed = true
          return next
        })
        return changed ? Object.freeze({ ...visited, values }) : visited
      }
      default:
        return visited
    }
  }
}

/** Gives every parameter that is compared with a known column the codec of that column. */
export function annotateParams<N extends ASTNode>(node: N, tables: CodecTables): N {
  return new Annotate(tables).visitNode(node) as N
}
