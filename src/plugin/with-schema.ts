import type {
  ASTNode,
  CTENode,
  DeleteNode,
  InsertNode,
  JoinNode,
  MergeNode,
  SelectNode,
  TableRefNode,
  UpdateNode,
} from "../ast/nodes.ts"
import { ASTWalker, mapPreserve } from "../ast/walker.ts"
import { markStructural } from "./structural.ts"
import type { SumakPlugin } from "./types.ts"

interface Frame {
  readonly ctes: readonly CTENode[]
  visible: ReadonlySet<string>
}

/**
 * Prefixes every table reference with a schema, except a name that an enclosing WITH declares. A
 * non-recursive CTE sees only the CTEs before it, so `WITH users AS (SELECT * FROM users)` reads
 * the real table inside its own body.
 */
class SchemaQualifier extends ASTWalker {
  private readonly frames: Frame[] = []

  constructor(private readonly schema: string) {
    super()
  }

  private declared(ctes: readonly CTENode[]): Set<string> {
    return new Set(ctes.map((c) => c.name))
  }

  private framed<N extends { ctes: CTENode[] }>(node: N, run: () => N): N {
    if (node.ctes.length === 0) return run()
    this.frames.push({ ctes: node.ctes, visible: this.declared(node.ctes) })
    try {
      return run()
    } finally {
      this.frames.pop()
    }
  }

  override visitCTE(cte: CTENode): CTENode {
    const frame = this.frames[this.frames.length - 1]
    const owner = frame?.ctes.indexOf(cte) ?? -1
    if (!frame || owner === -1) return super.visitCTE(cte)
    const before = this.declared(frame.ctes.slice(0, cte.recursive ? owner + 1 : owner))
    const outer = frame.visible
    frame.visible = before
    try {
      return super.visitCTE(cte)
    } finally {
      frame.visible = outer
    }
  }

  private isCte(name: string): boolean {
    return this.frames.some((f) => f.visible.has(name))
  }

  private qualify(ref: TableRefNode): TableRefNode {
    if (ref.schema || this.isCte(ref.name)) return ref
    return { ...ref, schema: this.schema }
  }

  private qualifyOptional<R extends { type: string } | undefined>(ref: R): R {
    return (ref?.type === "table_ref" ? this.qualify(ref as unknown as TableRefNode) : ref) as R
  }

  private qualifyJoins(joins: JoinNode[]): JoinNode[] {
    return mapPreserve(joins, (j) => {
      const table = this.qualifyOptional(j.table)
      return table === j.table ? j : { ...j, table }
    })
  }

  override visitSelect(node: SelectNode): SelectNode {
    return this.framed(node, () => {
      const visited = super.visitSelect(node)
      const from = this.qualifyOptional(visited.from)
      const joins = this.qualifyJoins(visited.joins)
      return from === visited.from && joins === visited.joins
        ? visited
        : { ...visited, from, joins }
    })
  }

  override visitInsert(node: InsertNode): InsertNode {
    return this.framed(node, () => {
      const visited = super.visitInsert(node)
      return { ...visited, table: this.qualify(visited.table) }
    })
  }

  override visitUpdate(node: UpdateNode): UpdateNode {
    return this.framed(node, () => {
      const visited = super.visitUpdate(node)
      return {
        ...visited,
        table: this.qualify(visited.table),
        from: this.qualifyOptional(visited.from),
        joins: this.qualifyJoins(visited.joins),
      }
    })
  }

  override visitDelete(node: DeleteNode): DeleteNode {
    return this.framed(node, () => {
      const visited = super.visitDelete(node)
      return {
        ...visited,
        table: this.qualify(visited.table),
        using: this.qualifyOptional(visited.using),
        joins: this.qualifyJoins(visited.joins),
      }
    })
  }

  override visitMerge(node: MergeNode): MergeNode {
    return this.framed(node, () => {
      const visited = super.visitMerge(node)
      return {
        ...visited,
        target: this.qualify(visited.target),
        source: this.qualifyOptional(visited.source),
      }
    })
  }
}

/**
 * Plugin that prepends a schema name to all table references.
 *
 * ```ts
 * import { sumak, withSchema } from "sumak"
 * import { pgDialect } from "sumak/pg"
 *
 * const db = sumak({ dialect: pgDialect(), schema, plugins: [withSchema("public")] })
 *
 * db.selectFrom("users").select("id").toSQL()
 * // SELECT "id" FROM "public"."users"
 * ```
 *
 * A name that an enclosing WITH declares is a CTE, not a table, and is left alone at any depth.
 *
 * @internal
 */
export class WithSchemaPlugin implements SumakPlugin {
  readonly name = "with-schema"
  private schema: string

  constructor(schema: string) {
    this.schema = schema
    if (new.target === WithSchemaPlugin) markStructural(this)
  }

  transformTree(node: ASTNode): ASTNode {
    return new SchemaQualifier(this.schema).visitNode(node)
  }
}
