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
import { ASTWalker } from "../ast/walker.ts"
import { catalogOf } from "../schema/catalog.ts"
import type { NormalizedTable } from "../schema/table.ts"
import { findTable } from "./scope-resolve.ts"

type Tables = Readonly<Record<string, NormalizedTable>>

class CatalogWalker extends ASTWalker {
  readonly #tables: Tables
  readonly #ctes: Set<string>[] = []

  constructor(tables: Tables) {
    super()
    this.#tables = tables
  }

  #ref(ref: TableRefNode): TableRefNode {
    if (ref.catalog !== undefined) return ref
    if (ref.schema === undefined && this.#ctes.some((names) => names.has(ref.name))) return ref
    const found = findTable(this.#tables, ref)
    const catalog = found === undefined ? undefined : catalogOf(found.table)
    return catalog === undefined ? ref : { ...ref, catalog }
  }

  #join(join: JoinNode): JoinNode {
    if (join.table.type !== "table_ref") return join
    const table = this.#ref(join.table)
    return table === join.table ? join : { ...join, table }
  }

  #within<N>(node: { readonly ctes: readonly CTENode[] }, visit: () => N): N {
    this.#ctes.push(new Set(node.ctes.map((c) => c.name)))
    try {
      return visit()
    } finally {
      this.#ctes.pop()
    }
  }

  override visitSelect(node: SelectNode): SelectNode {
    return this.#within(node, () => {
      const visited = super.visitSelect(node)
      const from = visited.from?.type === "table_ref" ? this.#ref(visited.from) : visited.from
      const joins = visited.joins.map((j) => this.#join(j))
      const same = from === visited.from && joins.every((j, i) => j === visited.joins[i])
      return same ? visited : { ...visited, from, joins }
    })
  }

  override visitInsert(node: InsertNode): InsertNode {
    return this.#within(node, () => {
      const visited = super.visitInsert(node)
      const table = this.#ref(visited.table)
      return table === visited.table ? visited : { ...visited, table }
    })
  }

  override visitUpdate(node: UpdateNode): UpdateNode {
    return this.#within(node, () => {
      const visited = super.visitUpdate(node)
      const table = this.#ref(visited.table)
      const from = visited.from?.type === "table_ref" ? this.#ref(visited.from) : visited.from
      const joins = visited.joins.map((j) => this.#join(j))
      const same =
        table === visited.table &&
        from === visited.from &&
        joins.every((j, i) => j === visited.joins[i])
      return same ? visited : { ...visited, table, from, joins }
    })
  }

  override visitDelete(node: DeleteNode): DeleteNode {
    return this.#within(node, () => {
      const visited = super.visitDelete(node)
      const table = this.#ref(visited.table)
      const using = visited.using?.type === "table_ref" ? this.#ref(visited.using) : visited.using
      const joins = visited.joins.map((j) => this.#join(j))
      const same =
        table === visited.table &&
        using === visited.using &&
        joins.every((j, i) => j === visited.joins[i])
      return same ? visited : { ...visited, table, using, joins }
    })
  }

  override visitMerge(node: MergeNode): MergeNode {
    return this.#within(node, () => {
      const visited = super.visitMerge(node)
      const target = this.#ref(visited.target)
      const source =
        visited.source.type === "table_ref" ? this.#ref(visited.source) : visited.source
      return target === visited.target && source === visited.source
        ? visited
        : { ...visited, target, source }
    })
  }
}

const hasCatalogs = new WeakMap<object, boolean>()

/** Writes the database of every reference to a table declared with `catalog`, right before the printer. */
export function withCatalogs<N extends ASTNode>(node: N, tables: Tables): N {
  let any = hasCatalogs.get(tables)
  if (any === undefined) {
    any = Object.values(tables).some((t) => catalogOf(t) !== undefined)
    hasCatalogs.set(tables, any)
  }
  return any ? (new CatalogWalker(tables).visitNode(node) as N) : node
}
