import type {
  ASTNode,
  CTENode,
  JoinNode,
  SelectNode,
  SubqueryNode,
  TableFunctionNode,
  TableRefNode,
  ValuesClauseNode,
} from "../ast/nodes.ts"

type Ref = TableRefNode | SubqueryNode | JoinNode["table"] | SelectNode["from"] | undefined

export type Source<T, D> =
  | {
      readonly kind: "table"
      /** The key of the table in the schema. */
      readonly key: string
      /** The name the statement wrote, without a schema. */
      readonly name: string
      readonly table: T
    }
  | { readonly kind: "derived"; readonly outputs: D; readonly fn?: TableFunctionNode }

export interface Scope<T, D> {
  readonly sources: Map<string, Source<T, D>>
  /** A source of the statement is unknown to the schema, so a name that no source has may still be one of its columns. */
  opaque: boolean
}

export type Resolution<T, D> =
  | { readonly kind: "source"; readonly source: Source<T, D> }
  | {
      readonly kind: "ambiguous"
      readonly sources: readonly Source<T, D>[]
      readonly opaque: boolean
    }
  | { readonly kind: "none" }

/** The table a reference names: `schema.name` first, so a keyed schema is honoured, then the bare name, so `withSchema` finds what was typed. */
export function findTable<T>(
  tables: Readonly<Record<string, T>>,
  ref: { readonly name: string; readonly schema?: string },
): { readonly key: string; readonly table: T } | undefined {
  if (ref.schema !== undefined) {
    const qualified = `${ref.schema}.${ref.name}`
    if (Object.hasOwn(tables, qualified)) return { key: qualified, table: tables[qualified]! }
  }
  if (Object.hasOwn(tables, ref.name)) return { key: ref.name, table: tables[ref.name]! }
  return undefined
}

/**
 * The scope a list of table sources makes. A name in `ctes` is a derived source; its value is the
 * outputs the caller computed, or `undefined` when it does not model them, which makes the scope
 * opaque. A subquery in FROM is derived through `derive`, or opaque without it; a table function
 * through `fn`, which gets the sources to its left.
 */
export function scopeOf<T, D>(
  refs: readonly Ref[],
  tables: Readonly<Record<string, T>>,
  ctes: ReadonlyMap<string, D | undefined>,
  derive?: (query: SelectNode) => D,
  values?: (clause: ValuesClauseNode) => D,
  fn?: (source: TableFunctionNode, left: Scope<T, D>) => D,
): Scope<T, D> {
  const scope: Scope<T, D> = { sources: new Map(), opaque: false }
  for (const ref of refs) {
    if (ref === undefined) continue
    if (ref.type === "subquery") {
      if (ref.alias === undefined || derive === undefined) scope.opaque = true
      else scope.sources.set(ref.alias, { kind: "derived", outputs: derive(ref.query) })
      continue
    }
    if (ref.type === "values_clause" && values !== undefined) {
      scope.sources.set(ref.alias, { kind: "derived", outputs: values(ref) })
      continue
    }
    if (ref.type === "table_function" && fn !== undefined) {
      scope.sources.set(ref.alias, { kind: "derived", outputs: fn(ref, scope), fn: ref })
      continue
    }
    if (ref.type !== "table_ref") {
      scope.opaque = true
      continue
    }
    const name = ref.alias ?? ref.name
    if (ref.schema === undefined && ctes.has(ref.name)) {
      const outputs = ctes.get(ref.name)
      if (outputs === undefined) scope.opaque = true
      else scope.sources.set(name, { kind: "derived", outputs })
      continue
    }
    const found = findTable(tables, ref)
    if (found === undefined) scope.opaque = true
    else
      scope.sources.set(name, { kind: "table", key: found.key, name: ref.name, table: found.table })
  }
  return scope
}

/** The sources of each statement kind, in the order the statement lists them. */
export function statementRefs(node: ASTNode): readonly Ref[] {
  switch (node.type) {
    case "select":
      return node.joins.length === 0 ? [node.from] : [node.from, ...node.joins.map((j) => j.table)]
    case "update":
      return [node.table, node.from, ...node.joins.map((j) => j.table)]
    case "delete":
      return [node.table, node.using, ...node.joins.map((j) => j.table)]
    case "insert":
      return [node.table]
    case "merge":
      return [node.target, node.source]
    default:
      return []
  }
}

const NO_NAMES: ReadonlyMap<string, undefined> = new Map()

export function cteNames(node: {
  readonly ctes: readonly CTENode[]
}): ReadonlyMap<string, undefined> {
  if (node.ctes.length === 0) return NO_NAMES
  return new Map(node.ctes.map((c) => [c.name, undefined]))
}

/**
 * The source a column belongs to, looking through the scopes from the innermost out. A qualified
 * name stops at the first scope that has the alias, or at an opaque scope that lacks it; a bare
 * name takes the scope's only owner, and is `ambiguous` when two sources have it or the scope is
 * opaque.
 */
export function resolveColumn<T, D>(
  scopes: readonly Scope<T, D>[],
  table: string | undefined,
  column: string,
  owns: (source: Source<T, D>, column: string) => boolean,
): Resolution<T, D> {
  for (let i = scopes.length - 1; i >= 0; i--) {
    const scope = scopes[i]!
    if (table !== undefined) {
      const source = scope.sources.get(table)
      if (source !== undefined) return { kind: "source", source }
      if (scope.opaque) return { kind: "none" }
      continue
    }
    let first: Source<T, D> | undefined
    let owners: Source<T, D>[] | undefined
    for (const source of scope.sources.values()) {
      if (!owns(source, column)) continue
      if (first === undefined) first = source
      else (owners ??= [first]).push(source)
    }
    if (first !== undefined && owners === undefined && !scope.opaque) {
      return { kind: "source", source: first }
    }
    if (first !== undefined || scope.opaque) {
      const sources = owners ?? (first === undefined ? [] : [first])
      return { kind: "ambiguous", sources, opaque: scope.opaque }
    }
  }
  return { kind: "none" }
}
