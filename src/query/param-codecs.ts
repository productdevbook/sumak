import type {
  ASTNode,
  CTENode,
  ColumnRefNode,
  DeleteNode,
  ExpressionNode,
  InsertNode,
  MergeNode,
  ParamNode,
  SelectNode,
  UpdateNode,
} from "../ast/nodes.ts"
import { ASTWalker } from "../ast/walker.ts"
import { jsonCodec } from "../schema/codec.ts"
import type { ColumnBuilder } from "../schema/column.ts"
import { paramTypeOf } from "../schema/param-type.ts"
import type { SQLDialect } from "../types.ts"
import { cteNames, resolveColumn, scopeOf, statementRefs } from "./scope-resolve.ts"
import type { Scope as ScopeOf } from "./scope-resolve.ts"

type Columns = Readonly<Record<string, ColumnBuilder<any, any, any>>>

/** The tables of a schema as far as parameter codecs need them. */
export type CodecTables = Readonly<Record<string, { readonly columns: Columns }>>

type Scope = ScopeOf<CodecTables[string], undefined>

const COMPARISONS: ReadonlySet<string> = new Set(["=", "!=", "<>", ">", ">=", "<", "<="])

class Annotate extends ASTWalker {
  readonly #tables: CodecTables
  readonly #typed: boolean
  readonly #scopes: Scope[] = []

  constructor(tables: CodecTables, dialect: SQLDialect | undefined) {
    super()
    this.#tables = tables
    this.#typed = dialect === "mssql"
  }

  #scopeOf(node: ASTNode): Scope {
    return scopeOf(statementRefs(node), this.#tables, cteNames(node as { ctes: CTENode[] }))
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
    return this.#within(this.#scopeOf(node), () => super.visitSelect(node))
  }

  override visitUpdate(node: UpdateNode): UpdateNode {
    return this.#within(this.#scopeOf(node), () => {
      const visited = super.visitUpdate(node)
      if (!this.#typed) return visited
      let changed = false
      const set = visited.set.map((s) => {
        const value = this.#annotated(s.value, { column: s.column })
        if (value === s.value) return s
        changed = true
        return { ...s, value }
      })
      return changed ? Object.freeze({ ...visited, set }) : visited
    })
  }

  override visitDelete(node: DeleteNode): DeleteNode {
    return this.#within(this.#scopeOf(node), () => super.visitDelete(node))
  }

  override visitInsert(node: InsertNode): InsertNode {
    return this.#within(this.#scopeOf(node), () => {
      const visited = super.visitInsert(node)
      if (!this.#typed) return visited
      let changed = false
      const values = visited.values.map((row) =>
        row.map((value, i) => {
          const column = visited.columns[i]
          const next = column === undefined ? value : this.#annotated(value, { column })
          if (next !== value) changed = true
          return next
        }),
      )
      return changed ? Object.freeze({ ...visited, values }) : visited
    })
  }

  override visitMerge(node: MergeNode): MergeNode {
    const scope = this.#scopeOf(node)
    if (node.source.type === "table_ref") {
      const source = scope.sources.get(node.source.alias ?? node.source.name)
      if (source !== undefined) scope.sources.set(node.sourceAlias, source)
    }
    return this.#within(scope, () => super.visitMerge(node))
  }

  #columnOf(
    ref: Pick<ColumnRefNode, "column" | "table">,
  ): { codec: ParamNode["codec"]; dataType: string; label: string } | undefined {
    const found = resolveColumn(this.#scopes, ref.table, ref.column, (s, c) =>
      s.kind === "table" ? Object.hasOwn(s.table.columns, c) : false,
    )
    if (found.kind !== "source" || found.source.kind !== "table") return undefined
    const { name, table } = found.source
    if (!Object.hasOwn(table.columns, ref.column)) return undefined
    const def = table.columns[ref.column]!._def
    if (def.codec === undefined && !this.#typed) return undefined
    return {
      codec: def.codec,
      dataType: def.dialectTypes?.mssql ?? def.dataType,
      label: `${name}.${ref.column}`,
    }
  }

  #annotated(
    operand: ExpressionNode,
    against: Pick<ColumnRefNode, "column" | "table"> | ExpressionNode,
  ): ExpressionNode {
    if (operand.type !== "param" || operand.value === null) return operand
    if (operand.codec !== undefined && !this.#typed) return operand
    if ("type" in against && against.type !== "column_ref") return operand
    const found = this.#columnOf(against as Pick<ColumnRefNode, "column" | "table">)
    if (found === undefined) return operand
    const codec = operand.codec === undefined && found.codec !== jsonCodec ? found.codec : undefined
    const paramType =
      this.#typed && operand.paramType === undefined ? paramTypeOf(found.dataType) : undefined
    if (codec === undefined && paramType === undefined) return operand
    return Object.freeze({
      ...operand,
      ...(codec === undefined ? {} : { codec, column: found.label }),
      ...(paramType === undefined ? {} : { paramType }),
    })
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

/**
 * Gives every parameter that is compared with, or written to, a known column the codec of that
 * column, and on SQL Server the type of it.
 */
export function annotateParams<N extends ASTNode>(
  node: N,
  tables: CodecTables,
  dialect?: SQLDialect,
): N {
  return new Annotate(tables, dialect).visitNode(node) as N
}
