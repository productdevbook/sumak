import type {
  ASTNode,
  CTENode,
  DeleteNode,
  InsertNode,
  MergeNode,
  SelectNode,
  TableRefNode,
  UpdateNode,
} from "../ast/nodes.ts"
import type { TclNode } from "../ast/tcl-nodes.ts"
import { ASTWalker } from "../ast/walker.ts"
import { InvalidArgumentError } from "../errors.ts"
import type { CompiledQuery } from "../types.ts"
import type { QueryOperation } from "./types.ts"

const LABEL = /^[A-Za-z0-9 _.:/-]{1,128}$/

/** Returns `label`, or throws when it could end or nest the SQL comment it may be sent in. */
export function assertLabel(label: unknown): string {
  if (typeof label !== "string" || !LABEL.test(label)) {
    throw new InvalidArgumentError(
      "a label is 1 to 128 characters of A-Z a-z 0-9 space _ . : / -, written in the code and never taken from a request",
    )
  }
  return label
}

export function withLabelComment(sql: string, label: string): string {
  return `/* label=${label} */ ${sql}`
}

/** The name a server keeps a statement under: the same text has the same name in every process. */
export function statementNameOf(sql: string): string {
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let i = 0; i < sql.length; i++) {
    const unit = sql.charCodeAt(i)
    h1 = Math.imul(h1 ^ unit, 2654435761)
    h2 = Math.imul(h2 ^ unit, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  const high = (h2 >>> 0).toString(16).padStart(8, "0")
  const low = (h1 >>> 0).toString(16).padStart(8, "0")
  return `sumak_${(high + low).slice(-12)}`
}

function nameOf(ref: TableRefNode): string {
  return [ref.catalog, ref.schema, ref.name].filter((part) => part !== undefined).join(".")
}

type Statement = SelectNode | InsertNode | UpdateNode | DeleteNode | MergeNode

class Tables extends ASTWalker {
  readonly names = new Set<string>()
  crossTenantReason: string | undefined
  #ctes: ReadonlySet<string> = new Set()
  readonly #visible = new WeakMap<CTENode, ReadonlySet<string>>()

  #source(ref: { readonly type: string } | undefined): void {
    if (ref?.type !== "table_ref") return
    const table = ref as TableRefNode
    if (table.schema === undefined && this.#ctes.has(table.name)) return
    this.names.add(nameOf(table))
  }

  #within<N extends Statement>(node: N, visit: () => N): N {
    const outer = this.#ctes
    // One RECURSIVE keyword covers the whole list, so then every name is visible to every query.
    const recursive = node.ctes.some((cte) => cte.recursive)
    const all = new Set([...outer, ...node.ctes.map((cte) => cte.name)])
    let before = outer
    for (const cte of node.ctes) {
      this.#visible.set(cte, recursive ? all : before)
      before = new Set([...before, cte.name])
    }
    this.#ctes = all
    try {
      return visit()
    } finally {
      this.#ctes = outer
    }
  }

  override visitCTE(cte: CTENode): CTENode {
    const outer = this.#ctes
    this.#ctes = this.#visible.get(cte) ?? outer
    try {
      return super.visitCTE(cte)
    } finally {
      this.#ctes = outer
    }
  }

  override visitSelect(node: SelectNode): SelectNode {
    this.crossTenantReason ??= node.crossTenantReason
    return this.#within(node, () => {
      this.#source(node.from)
      for (const join of node.joins) this.#source(join.table)
      return super.visitSelect(node)
    })
  }

  override visitInsert(node: InsertNode): InsertNode {
    this.names.add(nameOf(node.table))
    return this.#within(node, () => super.visitInsert(node))
  }

  override visitUpdate(node: UpdateNode): UpdateNode {
    this.names.add(nameOf(node.table))
    return this.#within(node, () => {
      this.#source(node.from)
      for (const join of node.joins) this.#source(join.table)
      return super.visitUpdate(node)
    })
  }

  override visitDelete(node: DeleteNode): DeleteNode {
    this.names.add(nameOf(node.table))
    return this.#within(node, () => {
      this.#source(node.using)
      for (const join of node.joins) this.#source(join.table)
      return super.visitDelete(node)
    })
  }

  override visitMerge(node: MergeNode): MergeNode {
    this.names.add(nameOf(node.target))
    return this.#within(node, () => {
      this.#source(node.source)
      return super.visitMerge(node)
    })
  }
}

const OPERATIONS: Partial<Record<(ASTNode | TclNode)["type"], QueryOperation>> = {
  select: "SELECT",
  insert: "INSERT",
  update: "UPDATE",
  delete: "DELETE",
  merge: "MERGE",
  explain: "EXPLAIN",
  tcl_begin: "BEGIN",
  tcl_commit: "COMMIT",
  tcl_rollback: "ROLLBACK",
  tcl_savepoint: "SAVEPOINT",
  tcl_release_savepoint: "RELEASE",
}

/** What the final AST of a statement says about it. */
export interface StatementFacts {
  readonly operation?: QueryOperation
  readonly table?: string
  readonly tables: readonly string[]
  readonly crossTenantReason?: string
}

function primaryTable(node: ASTNode): string | undefined {
  switch (node.type) {
    case "insert":
    case "update":
    case "delete":
      return nameOf(node.table)
    case "merge":
      return nameOf(node.target)
    case "select": {
      const from = node.from
      if (from?.type !== "table_ref") return undefined
      const cte = from.schema === undefined && node.ctes.some((c) => c.name === from.name)
      return cte ? undefined : nameOf(from)
    }
    default:
      return undefined
  }
}

function factsOf(node: ASTNode | TclNode): StatementFacts {
  const operation = OPERATIONS[node.type]
  const statement = node.type === "explain" ? node.statement : node
  if (statement.type.startsWith("tcl_")) return { operation, tables: [] }
  const found = new Tables()
  found.visitNode(statement as ASTNode)
  const table = primaryTable(statement as ASTNode)
  const names = [...found.names]
  return {
    operation,
    table,
    tables: Object.freeze(
      table === undefined ? names : [table, ...names.filter((name) => name !== table)],
    ),
    crossTenantReason: found.crossTenantReason,
  }
}

/**
 * What a compiled statement carries for the events of its runs. `visible` holds the positions of
 * the parameters tied to a column that is not sensitive; it is `undefined` when the schema has no
 * sensitive column.
 */
export class StatementInfo {
  readonly #node: ASTNode | TclNode
  readonly #visible: ReadonlySet<number> | undefined
  #facts: StatementFacts | undefined

  constructor(node: ASTNode | TclNode, visible?: ReadonlySet<number>) {
    this.#node = node
    this.#visible = visible
  }

  get label(): string | undefined {
    const node = this.#node.type === "explain" ? this.#node.statement : this.#node
    return (node as { readonly label?: string }).label
  }

  get facts(): StatementFacts {
    return (this.#facts ??= factsOf(this.#node))
  }

  /** The positions a printer must hide, or `undefined` when the schema marks no column. */
  sensitiveParams(count: number): readonly number[] | undefined {
    const visible = this.#visible
    return visible === undefined ? undefined : positions(count).filter((i) => !visible.has(i))
  }

  /** The same statement with parameters that no longer match its AST. */
  withoutVisibleParams(): StatementInfo {
    return this.#visible === undefined ? this : new StatementInfo(this.#node, new Set())
  }
}

/** Every position of `count` parameters. */
export function positions(count: number): readonly number[] {
  return Array.from({ length: count }, (_, i) => i)
}

const INFO: unique symbol = Symbol("sumak.statement")

/** Attaches `info` where neither a spread nor an equality check sees it. */
export function describeStatement(
  query: CompiledQuery,
  info: StatementInfo | undefined,
): CompiledQuery {
  if (info === undefined) return query
  const target = Object.isExtensible(query) ? query : { ...query }
  return Object.defineProperty(target, INFO, {
    value: info,
    enumerable: false,
    configurable: true,
  })
}

export function statementInfoOf(query: CompiledQuery): StatementInfo | undefined {
  return (query as { readonly [INFO]?: StatementInfo })[INFO]
}
