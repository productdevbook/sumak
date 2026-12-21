import type {
  ASTNode,
  CTENode,
  ColumnRefNode,
  DeleteNode,
  ExpressionNode,
  InsertNode,
  MergeNode,
  OrderByNode,
  RawNode,
  SelectNode,
  TableFunctionNode,
  UpdateNode,
  ValuesClauseNode,
} from "../ast/nodes.ts"
import { ASTWalker } from "../ast/walker.ts"
import { InvalidQueryError } from "../errors.ts"
import type { NameMap, TableNames } from "../schema/name-map.ts"
import {
  RAW_SENTINEL_RE,
  decodeIdentSentinel,
  elementSentinel,
  identSentinel,
} from "../utils/raw-sentinel.ts"
import { resolveColumn, scopeOf, statementRefs } from "./scope-resolve.ts"
import type { Scope as ScopeOf, Source } from "./scope-resolve.ts"

type Outputs = ReadonlySet<string>
type Scope = ScopeOf<TableNames, Outputs>
type Ctes = ReadonlyMap<string, Outputs>
type Ref = Parameters<typeof scopeOf>[0][number]

/** The name an item of a select list gives its column, when it gives one. */
export function outputName(expr: ExpressionNode): string | undefined {
  switch (expr.type) {
    case "column_ref":
      return expr.alias ?? expr.column
    case "aliased_expr":
    case "function_call":
    case "window_function":
    case "json_access":
    case "date_interval":
    case "full_text_search":
      return expr.alias
    default:
      return undefined
  }
}

/** The columns SEARCH and CYCLE add to a recursive CTE. */
export function addedColumns(cte: Pick<CTENode, "search" | "cycle">): string[] {
  return [
    ...(cte.search === undefined ? [] : [cte.search.set]),
    ...(cte.cycle === undefined ? [] : [cte.cycle.set, cte.cycle.using]),
  ]
}

const valuesOutputs = (clause: ValuesClauseNode): Outputs => new Set(clause.columnAliases)

const functionOutputs = (source: TableFunctionNode): Outputs => new Set(source.columns)

const isJsonTable = (source: Source<TableNames, Outputs>): boolean =>
  source.kind === "derived" &&
  (source.fn?.fn === "json_elements" || source.fn?.fn === "json_entries")

function elementOf(
  source: Source<TableNames, Outputs>,
  column: string,
): ColumnRefNode["element"] | undefined {
  const fn = source.kind === "derived" ? source.fn : undefined
  if (fn === undefined || column !== "value") return undefined
  return fn.fn === "json_elements" ? fn.element : fn.fn === "json_entries" ? "json" : undefined
}

const owns = (source: Source<TableNames, Outputs>, column: string): boolean =>
  source.kind === "table" ? source.table.toDb.has(column) : source.outputs.has(column)

/** The columns `json_each` (SQLite) and `OPENJSON` (SQL Server) have besides the ones we name. */
const JSON_TABLE_COLUMNS: ReadonlySet<string> = new Set([
  "key",
  "value",
  "type",
  "atom",
  "id",
  "parent",
  "fullkey",
  "path",
  "json",
  "root",
])

/** The one item of a select list that is the column `name` itself, without an alias. */
function columnNamed(items: readonly ExpressionNode[], name: string): ColumnRefNode | undefined {
  const [item, second] = items.filter((c) => outputName(c) === name)
  if (second !== undefined || item?.type !== "column_ref") return undefined
  return item.alias === undefined ? item : undefined
}

const STAR: ExpressionNode = Object.freeze({ type: "star" })

class Mapper extends ASTWalker {
  readonly #tables: NameMap["tables"]
  #scopes: Scope[] = []
  #aliases: Outputs[] = []
  #ctes: Ctes = new Map()
  readonly #visible = new WeakMap<CTENode, Ctes>()
  readonly #setOrder = new WeakSet<OrderByNode>()
  readonly #ownOrder = new WeakMap<OrderByNode, readonly ExpressionNode[]>()
  #outputName = false
  #outputColumn: ColumnRefNode | undefined

  constructor(names: NameMap, self?: string) {
    super()
    this.#tables = names.tables
    const own = self === undefined ? undefined : names.tables[self]
    if (self !== undefined && own !== undefined) {
      const source: Source<TableNames, Outputs> = {
        kind: "table",
        key: self,
        name: self,
        table: own,
      }
      this.#scopes.push({ sources: new Map([[self, source]]), opaque: false })
      this.#aliases.push(new Set())
    }
  }

  #outputsOf(query: SelectNode, outer: Ctes): Outputs {
    const ctes = this.#ctesOf(query, outer)
    const scope = scopeOf(
      statementRefs(query),
      this.#tables,
      ctes,
      (q) => this.#outputsOf(q, ctes),
      valuesOutputs,
      functionOutputs,
    )
    const out = new Set<string>()
    for (const item of query.columns) {
      if (item.type !== "star") {
        const name = outputName(item)
        if (name !== undefined) out.add(name)
        continue
      }
      for (const [, source] of this.#starSources(item.table, scope)) {
        if (source.kind === "table") for (const key of source.table.order) out.add(key)
        else for (const name of source.outputs) out.add(name)
      }
    }
    return out
  }

  #ctesOf(node: { readonly ctes: readonly CTENode[] }, outer: Ctes): Ctes {
    if (node.ctes.length === 0) return outer
    let visible: Ctes = outer
    for (const cte of node.ctes) {
      const before: Ctes = cte.recursive
        ? new Map([...visible, [cte.name, new Set<string>()]])
        : visible
      this.#visible.set(cte, before)
      visible = new Map([
        ...visible,
        [cte.name, new Set([...this.#outputsOf(cte.query, before), ...addedColumns(cte)])],
      ])
    }
    return visible
  }

  #starSources(
    table: string | undefined,
    scope: Scope,
  ): readonly (readonly [string, Source<TableNames, Outputs>])[] {
    if (table === undefined) return [...scope.sources]
    const source = scope.sources.get(table)
    return source === undefined ? [] : [[table, source]]
  }

  #expandStars(
    columns: readonly ExpressionNode[],
    scope: Scope,
    qualify: boolean,
  ): readonly ExpressionNode[] {
    if (!columns.some((c) => c.type === "star")) return columns
    const out: ExpressionNode[] = []
    for (const item of columns) {
      if (item.type !== "star") {
        out.push(item)
        continue
      }
      const sources = this.#starSources(item.table, scope)
      const needs = sources.some(([, s]) =>
        s.kind === "table" ? s.table.differs : elementOf(s, "value") !== undefined,
      )
      if (!needs) {
        out.push(item)
        continue
      }
      if (item.table === undefined && scope.opaque) {
        throw new InvalidQueryError("select * over a source with unknown columns: list the columns")
      }
      for (const [alias, source] of sources) {
        const keys = source.kind === "table" ? source.table.order : [...source.outputs]
        for (const column of keys) {
          out.push(
            Object.freeze({
              type: "column_ref",
              ...(qualify ? { table: alias } : {}),
              column,
            }) as ColumnRefNode,
          )
        }
      }
    }
    return out
  }

  #aliased(before: readonly ExpressionNode[], after: readonly ExpressionNode[]): ExpressionNode[] {
    return after.map((mapped, i) => {
      const original = before[i]
      if (
        original?.type === "column_ref" &&
        original.alias === undefined &&
        mapped.type === "column_ref" &&
        mapped.column !== original.column
      ) {
        return Object.freeze({ ...mapped, alias: original.column })
      }
      return mapped
    })
  }

  #within<N>(scope: Scope, aliases: Outputs, visit: () => N): N {
    this.#scopes.push(scope)
    this.#aliases.push(aliases)
    try {
      return visit()
    } finally {
      this.#scopes.pop()
      this.#aliases.pop()
    }
  }

  #detached<N>(visit: () => N): N {
    const scopes = this.#scopes
    const aliases = this.#aliases
    this.#scopes = []
    this.#aliases = []
    try {
      return visit()
    } finally {
      this.#scopes = scopes
      this.#aliases = aliases
    }
  }

  #target(scope: Scope, ref: Ref): TableNames | undefined {
    if (ref === undefined || ref.type !== "table_ref") return undefined
    const source = scope.sources.get(ref.alias ?? ref.name)
    return source?.kind === "table" ? source.table : undefined
  }

  #statement<N extends { readonly ctes: readonly CTENode[] }>(
    node: N,
    refs: readonly Ref[],
    run: (scope: Scope, ctes: Ctes) => N,
  ): N {
    const outer = this.#ctes
    const ctes = this.#ctesOf(node, outer)
    this.#ctes = ctes
    try {
      const scope = scopeOf(
        refs,
        this.#tables,
        ctes,
        (q) => this.#outputsOf(q, ctes),
        valuesOutputs,
        functionOutputs,
      )
      return run(scope, ctes)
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
    return this.#statement(node, statementRefs(node), (scope) => {
      const listed =
        node.columns.length === 0 &&
        [...scope.sources.values()].some((s) => elementOf(s, "value") !== undefined)
          ? [STAR]
          : node.columns
      const columns = this.#expandStars(listed, scope, true)
      const base = columns === node.columns ? node : { ...node, columns: [...columns] }
      const aliases = new Set(base.columns.flatMap((c) => outputName(c) ?? []))
      if (node.setOp !== undefined) for (const o of node.orderBy) this.#setOrder.add(o)
      for (const o of node.orderBy) this.#ownOrder.set(o, base.columns)
      const visited = this.#within(scope, aliases, () => super.visitSelect(base))
      const aliased = this.#aliased(base.columns, visited.columns)
      return aliased.every((c, i) => c === visited.columns[i])
        ? visited
        : { ...visited, columns: aliased }
    })
  }

  override visitOrderBy(order: OrderByNode): OrderByNode {
    if (
      this.#setOrder.has(order) &&
      order.expr.type === "column_ref" &&
      order.expr.table === undefined
    ) {
      return order
    }
    const { expr } = order
    this.#outputName =
      this.#ownOrder.has(order) &&
      expr.type === "column_ref" &&
      expr.table === undefined &&
      this.#aliases.at(-1)?.has(expr.column) === true
    this.#outputColumn = this.#outputName
      ? columnNamed(this.#ownOrder.get(order)!, (expr as ColumnRefNode).column)
      : undefined
    try {
      return super.visitOrderBy(order)
    } finally {
      this.#outputName = false
      this.#outputColumn = undefined
    }
  }

  #returning(
    node: InsertNode | UpdateNode | DeleteNode | MergeNode,
    scope: Scope,
  ): readonly ExpressionNode[] {
    return this.#expandStars(node.returning, scope, false)
  }

  #finish<N extends InsertNode | UpdateNode | DeleteNode | MergeNode>(
    base: N,
    scope: Scope,
    visit: (n: N) => N,
  ): N {
    const aliases = new Set(base.returning.flatMap((c) => outputName(c) ?? []))
    const visited = this.#within(scope, aliases, () => visit(base))
    const returning = this.#aliased(base.returning, visited.returning)
    return returning.every((c, i) => c === visited.returning[i])
      ? visited
      : { ...visited, returning }
  }

  override visitInsert(node: InsertNode): InsertNode {
    return this.#statement(node, statementRefs(node), (scope) => {
      const target = this.#target(scope, node.table)
      const toDb = (column: string): string => target?.toDb.get(column) ?? column
      const returning = this.#returning(node, scope)
      const own = scope.sources.get(node.table.alias ?? node.table.name)
      if (own !== undefined) scope.sources.set("excluded", own)
      const base: InsertNode = {
        ...node,
        columns: node.columns.map(toDb),
        returning: [...returning],
        source: undefined,
        ...(node.onConflict === undefined
          ? {}
          : {
              onConflict: {
                ...node.onConflict,
                columns: node.onConflict.columns.map(toDb),
                ...(node.onConflict.keys === undefined
                  ? {}
                  : {
                      keys: node.onConflict.keys.map((k) => ({
                        ...k,
                        columns: k.columns.map(toDb),
                        identity: k.identity.map(toDb),
                      })),
                    }),
                action:
                  node.onConflict.action === "nothing"
                    ? node.onConflict.action
                    : {
                        set: node.onConflict.action.set.map((s) => ({
                          ...s,
                          column: toDb(s.column),
                        })),
                      },
              },
            }),
        ...(node.onDuplicateKeyUpdate === undefined
          ? {}
          : {
              onDuplicateKeyUpdate: node.onDuplicateKeyUpdate.map((s) => ({
                ...s,
                column: toDb(s.column),
              })),
            }),
      }
      const finished = this.#finish(base, scope, (n) => super.visitInsert(n))
      const source =
        node.source === undefined ? undefined : this.#detached(() => this.visitSelect(node.source!))
      return source === undefined ? finished : { ...finished, source }
    })
  }

  #primaryKey(
    node: UpdateNode | DeleteNode,
    target: TableNames | undefined,
  ): { primaryKey?: string[] } {
    return node.primaryKey === undefined
      ? {}
      : { primaryKey: node.primaryKey.map((c) => target?.toDb.get(c) ?? c) }
  }

  override visitUpdate(node: UpdateNode): UpdateNode {
    return this.#statement(node, statementRefs(node), (scope) => {
      const target = this.#target(scope, node.table)
      const base: UpdateNode = {
        ...node,
        set: node.set.map((s) => ({ ...s, column: target?.toDb.get(s.column) ?? s.column })),
        ...this.#primaryKey(node, target),
        returning: [...this.#returning(node, scope)],
      }
      return this.#finish(base, scope, (n) => super.visitUpdate(n))
    })
  }

  override visitDelete(node: DeleteNode): DeleteNode {
    return this.#statement(node, statementRefs(node), (scope) => {
      const base: DeleteNode = {
        ...node,
        ...this.#primaryKey(node, this.#target(scope, node.table)),
        returning: [...this.#returning(node, scope)],
      }
      return this.#finish(base, scope, (n) => super.visitDelete(n))
    })
  }

  override visitMerge(node: MergeNode): MergeNode {
    return this.#statement(node, statementRefs(node), (scope) => {
      if (node.source.type === "table_ref") {
        const source = scope.sources.get(node.source.alias ?? node.source.name)
        if (source !== undefined) scope.sources.set(node.sourceAlias, source)
      } else if (node.source.alias !== undefined && node.source.alias !== node.sourceAlias) {
        const source = scope.sources.get(node.source.alias)
        if (source !== undefined) scope.sources.set(node.sourceAlias, source)
      }
      const target = this.#target(scope, node.target)
      const toDb = (column: string): string => target?.toDb.get(column) ?? column
      const base: MergeNode = {
        ...node,
        returning: [...this.#returning(node, scope)],
        whens: node.whens.map((w) => {
          if (w.type === "not_matched") return { ...w, columns: w.columns.map(toDb) }
          if (w.set === undefined) return w
          return { ...w, set: w.set.map((s) => ({ ...s, column: toDb(s.column) })) }
        }),
      }
      return this.#finish(base, scope, (n) => super.visitMerge(n))
    })
  }

  #dbName(table: string | undefined, column: string): string | undefined {
    const found = resolveColumn(this.#scopes, table, column, owns)
    if (found.kind === "source") {
      return found.source.kind === "table" ? found.source.table.toDb.get(column) : undefined
    }
    if (found.kind === "none" || found.opaque) return undefined
    const names = new Set(
      found.sources.map((s) => (s.kind === "table" ? s.table.toDb.get(column)! : column)),
    )
    if (names.size === 1) return [...names][0]
    if (this.#aliases[this.#aliases.length - 1]?.has(column)) return undefined
    throw new InvalidQueryError(`"${column}" is ambiguous: qualify it with the alias`)
  }

  /** A reference to the value of a JSON table function, marked for the printer. */
  #element(
    table: string | undefined,
    column: string,
  ): Pick<ColumnRefNode, "table" | "element"> | undefined {
    if (column !== "value") return undefined
    const found = resolveColumn(this.#scopes, table, column, owns)
    if (found.kind !== "source") return undefined
    const element = elementOf(found.source, column)
    if (element === undefined) return undefined
    if (table !== undefined) return { table, element }
    const alias = this.#aliasOf(found.source)
    return alias === undefined ? { element } : { table: alias, element }
  }

  /** The alias of a source that shares its scope with others. */
  #aliasOf(source: Source<TableNames, Outputs>): string | undefined {
    const scope = this.#scopes.findLast((s) => [...s.sources.values()].includes(source))!
    if (scope.sources.size === 1) return undefined
    return [...scope.sources].find(([, s]) => s === source)![0]
  }

  /** A bare name another column of a JSON table function has too needs the alias of its table. */
  #qualifier(column: string, db: string, given?: string): string | undefined {
    if (!JSON_TABLE_COLUMNS.has(db.toLowerCase())) return undefined
    const scope = this.#scopes.at(-1)
    if (scope === undefined || ![...scope.sources.values()].some((s) => isJsonTable(s))) {
      return undefined
    }
    if (given !== undefined) return given
    const found = resolveColumn([scope], undefined, column, owns)
    return found.kind === "source" ? this.#aliasOf(found.source) : undefined
  }

  /**
   * SQLite reads a name in ORDER BY as an output only when the output is written with AS, so a plain
   * column is ordered by with the same alias of its table as in the select list.
   */
  #orderQualifier(db: string): string | undefined {
    const item = this.#outputColumn
    if (item === undefined || this.#element(item.table, item.column) !== undefined) return undefined
    return this.#qualifier(item.column, db, item.table)
  }

  #raw(expr: RawNode): RawNode {
    if (!expr.sql.includes("SUMAK_IDENT:")) return expr
    const sql = expr.sql.replace(RAW_SENTINEL_RE, (match, _param, ident: string | undefined) => {
      if (ident === undefined) return match
      const parts = decodeIdentSentinel(ident)
      if (parts.length <= 2) {
        const at = parts.length === 2 ? parts[0] : undefined
        const found = this.#element(at, parts.at(-1)!)
        if (found?.element !== undefined) {
          return elementSentinel(
            found.table === undefined ? ["value"] : [found.table, "value"],
            found.element,
          )
        }
      }
      if (parts.length === 1) {
        const db = this.#dbName(undefined, parts[0]!)
        return db === undefined ? match : identSentinel([db])
      }
      if (parts.length === 2) {
        const db = this.#dbName(parts[0], parts[1]!)
        return db === undefined ? match : identSentinel([parts[0]!, db])
      }
      return match
    })
    return sql === expr.sql ? expr : { ...expr, sql }
  }

  override visitExpression(expr: ExpressionNode): ExpressionNode {
    if (expr.type === "column_ref") {
      const bare = expr.table === undefined && !this.#outputName
      const found =
        bare || expr.table !== undefined ? this.#element(expr.table, expr.column) : undefined
      if (found !== undefined) return Object.freeze({ ...expr, ...found })
      const db = this.#dbName(expr.table, expr.column)
      const table = bare
        ? this.#qualifier(expr.column, db ?? expr.column)
        : this.#orderQualifier(db ?? expr.column)
      if (table !== undefined) return Object.freeze({ ...expr, table, column: db ?? expr.column })
      return db === undefined || db === expr.column ? expr : Object.freeze({ ...expr, column: db })
    }
    const visited = super.visitExpression(expr)
    return visited.type === "raw" ? this.#raw(visited) : visited
  }
}

/** The same pass over one expression of a table's definition, with that table as its only source. */
export function mapExpression(node: ExpressionNode, names: NameMap, table: string): ExpressionNode {
  return new Mapper(names, table).visitExpression(node)
}

/**
 * Replaces the TypeScript keys of a statement by the names the database knows, right before the
 * printer, and marks the references to the values of JSON table functions. A reference the schema
 * does not resolve is left as written. `functions` says whether the statement has a table function.
 */
export function mapNames<N extends ASTNode>(node: N, names: NameMap, functions = true): N {
  if (!names.differs && !functions) return node
  return new Mapper(names).visitNode(node) as N
}
