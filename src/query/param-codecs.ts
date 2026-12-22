import type {
  ASTNode,
  BinaryOpNode,
  CTENode,
  ColumnRefNode,
  DeleteNode,
  ExpressionNode,
  InsertNode,
  MergeNode,
  ParamNode,
  SelectNode,
  TableFunctionNode,
  TableRefNode,
  UpdateNode,
} from "../ast/nodes.ts"
import { ASTWalker, mapPreserve } from "../ast/walker.ts"
import { isPlaceholder } from "../builder/compiled.ts"
import { LateValue } from "../plugin/late-bound.ts"
import { arrayElementType } from "../schema/array-type.ts"
import { jsonCodec } from "../schema/codec.ts"
import type { ColumnBuilder, ColumnDef } from "../schema/column.ts"
import { paramTypeOf } from "../schema/param-type.ts"
import type { SQLDialect } from "../types.ts"
import { resolveJsonQueries } from "./json-queries.ts"
import { cteNames, findTable, resolveColumn, scopeOf, statementRefs } from "./scope-resolve.ts"
import type { Scope as ScopeOf } from "./scope-resolve.ts"
import { unnestTypes } from "./unnest.ts"

type Columns = Readonly<Record<string, ColumnBuilder<any, any, any>>>

/** The tables of a schema as far as parameter codecs need them. */
export type CodecTables = Readonly<Record<string, { readonly columns: Columns }>>

type Scope = ScopeOf<CodecTables[string], undefined>

const COMPARISONS: ReadonlySet<string> = new Set(["=", "!=", "<>", ">", ">=", "<", "<="])
const MATCHES: ReadonlySet<string> = new Set([
  "LIKE",
  "NOT LIKE",
  "ILIKE",
  "NOT ILIKE",
  "IS DISTINCT FROM",
  "IS NOT DISTINCT FROM",
])

type Assignment = { column: string; value: ExpressionNode }

/** True when a column of the schema is `.sensitive()`. */
export function hasSensitiveColumn(tables: CodecTables): boolean {
  return Object.values(tables).some((table) =>
    Object.values(table.columns).some((column) => column._def.sensitive === true),
  )
}

/** How `in()` binds a list of values: one parameter each, or one array on PostgreSQL. */
export type InList = "values" | "array"

class Annotate extends ASTWalker {
  readonly #tables: CodecTables
  readonly #typed: boolean
  readonly #marks: boolean
  readonly #arrays: boolean
  readonly #pg: boolean
  readonly #scopes: Scope[] = []
  /** The target of the INSERT being visited: `excluded` has its columns. */
  #inserted: string | undefined
  functions = false
  /** The statement has a `json_from`, which `resolveJsonQueries` has to prepare. */
  json = false

  constructor(
    tables: CodecTables,
    dialect: SQLDialect | undefined,
    marks: boolean,
    inList: InList,
  ) {
    super()
    this.#tables = tables
    this.#typed = dialect === "mssql"
    this.#marks = marks
    this.#pg = dialect === "pg"
    this.#arrays = dialect === "pg" && inList === "array"
  }

  #markedBy(def: ColumnDef | undefined, value: ExpressionNode): ExpressionNode {
    if (!this.#marks || value.type !== "param" || value.visible) return value
    return def === undefined || def.sensitive ? value : Object.freeze({ ...value, visible: true })
  }

  /** Marks a value written to `column` of `table`. */
  #written(value: ExpressionNode, table: TableRefNode, column: string): ExpressionNode {
    const columns = findTable(this.#tables, table)?.table.columns
    const def =
      columns !== undefined && Object.hasOwn(columns, column) ? columns[column]!._def : undefined
    return this.#markedBy(def, value)
  }

  #assigned(set: Assignment[], table: TableRefNode): Assignment[] {
    return set.map((s) => ({ ...s, value: this.#written(s.value, table, s.column) }))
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
    const table = node.table.alias ?? node.table.name
    return this.#within(this.#scopeOf(node), () => {
      const visited = super.visitUpdate(node)
      const stored = this.#storedSet(visited.set, node.table)
      if (!this.#typed && !this.#marks) {
        return stored === visited.set ? visited : Object.freeze({ ...visited, set: stored })
      }
      let changed = false
      const set = stored.map((s) => {
        const typed = this.#typed ? this.#annotated(s.value, { table, column: s.column }) : s.value
        const value = this.#written(typed, visited.table, s.column)
        if (value === s.value) return s
        changed = true
        return { ...s, value }
      })
      return changed || stored !== visited.set ? Object.freeze({ ...visited, set }) : visited
    })
  }

  protected override visitTableFunction(source: TableFunctionNode): TableFunctionNode {
    this.functions = true
    return super.visitTableFunction(source)
  }

  override visitDelete(node: DeleteNode): DeleteNode {
    return this.#within(this.#scopeOf(node), () => super.visitDelete(node))
  }

  #unnested(node: InsertNode, scope: Scope): InsertNode {
    if (node.unnest === undefined || !this.#pg) return node
    const target = scope.sources.get(node.table.alias ?? node.table.name)
    const columns = target?.kind === "table" ? target.table?.columns : undefined
    return Object.freeze({ ...node, unnest: { types: unnestTypes(node, columns) } })
  }

  override visitInsert(node: InsertNode): InsertNode {
    const table = node.table.alias ?? node.table.name
    const scope = this.#scopeOf(node)
    return this.#within(scope, () => {
      const outer = this.#inserted
      this.#inserted = table
      let visited: InsertNode
      try {
        visited = this.#upsert(this.#storedInsert(super.visitInsert(node)))
      } finally {
        this.#inserted = outer
      }
      if (!this.#typed && !this.#marks) return this.#unnested(visited, scope)
      let changed = false
      const conflict = visited.onConflict
      if (this.#typed && conflict !== undefined && conflict.action !== "nothing") {
        const set = conflict.action.set.map((s) => ({
          ...s,
          value: this.#annotated(s.value, { table, column: s.column }),
        }))
        visited = Object.freeze({ ...visited, onConflict: { ...conflict, action: { set } } })
      }
      const values = visited.values.map((row) =>
        row.map((value, i) => {
          const column = visited.columns[i]
          if (column === undefined) return value
          const typed = this.#typed ? this.#annotated(value, { table, column }) : value
          const next = this.#written(typed, visited.table, column)
          if (next !== value) changed = true
          return next
        }),
      )
      return this.#unnested(changed ? Object.freeze({ ...visited, values }) : visited, scope)
    })
  }

  #upsert(node: InsertNode): InsertNode {
    if (!this.#marks) return node
    const { onConflict, onDuplicateKeyUpdate, table } = node
    if (onDuplicateKeyUpdate !== undefined) {
      return { ...node, onDuplicateKeyUpdate: this.#assigned(onDuplicateKeyUpdate, table) }
    }
    if (onConflict === undefined || onConflict.action === "nothing") return node
    const action = { set: this.#assigned(onConflict.action.set, table) }
    return { ...node, onConflict: { ...onConflict, action } }
  }

  override visitMerge(node: MergeNode): MergeNode {
    const scope = this.#scopeOf(node)
    if (node.source.type === "table_ref") {
      const source = scope.sources.get(node.source.alias ?? node.source.name)
      if (source !== undefined) scope.sources.set(node.sourceAlias, source)
    }
    return this.#within(scope, () => {
      const visited = super.visitMerge(node)
      if (!this.#pg && !this.#marks && !this.#typed) return visited
      const table = node.target.alias ?? node.target.name
      const whens = mapPreserve(visited.whens, (when) => {
        if (when.type === "not_matched") {
          const typed = this.#storedRow(when.values, when.columns, node.target).map((value, i) =>
            this.#typedFor(value, table, when.columns[i]),
          )
          const same = typed.every((value, i) => value === when.values[i])
          const values = same ? when.values : typed
          if (this.#marks) {
            const marked = values.map((v, i) => this.#written(v, visited.target, when.columns[i]!))
            return { ...when, values: marked }
          }
          return values === when.values ? when : { ...when, values }
        }
        if (when.set === undefined) return when
        const set = mapPreserve(this.#storedSet(when.set, node.target), (s) => {
          const value = this.#typedFor(s.value, table, s.column)
          return value === s.value ? s : { ...s, value }
        })
        if (this.#marks) return { ...when, set: this.#assigned(set, visited.target) }
        return set === when.set ? when : { ...when, set }
      })
      return whens === visited.whens ? visited : Object.freeze({ ...visited, whens })
    })
  }

  #typedFor(value: ExpressionNode, table: string, column: string | undefined): ExpressionNode {
    return this.#typed && column !== undefined ? this.#annotated(value, { table, column }) : value
  }

  /**
   * `sql.json()` for a column that is not `jsonb` goes without its cast: `jsonb` reorders the keys
   * a `json` or text column would keep.
   */
  #stored(
    value: ExpressionNode,
    against: Pick<ColumnRefNode, "column" | "table"> | ExpressionNode,
  ): ExpressionNode {
    if (!this.#pg || value.type !== "param" || value.castType !== "jsonb") return value
    if ("type" in against && against.type !== "column_ref") return value
    const def = this.#found(against as Pick<ColumnRefNode, "column" | "table">)?.def
    if (def === undefined) return value
    if ((def.dialectTypes?.pg ?? def.dataType).toLowerCase() === "jsonb") return value
    const { castType: _cast, ...plain } = value
    return Object.freeze(plain)
  }

  #storedSet(set: UpdateNode["set"], target: TableRefNode): UpdateNode["set"] {
    const table = target.alias ?? target.name
    return mapPreserve(set, (s) => {
      const value = this.#stored(s.value, { table, column: s.column })
      return value === s.value ? s : { ...s, value }
    })
  }

  #storedRow(
    row: ExpressionNode[],
    columns: readonly string[],
    target: TableRefNode,
  ): ExpressionNode[] {
    const table = target.alias ?? target.name
    let next: ExpressionNode[] | undefined
    for (const [i, value] of row.entries()) {
      const column = columns[i]
      const stored = column === undefined ? value : this.#stored(value, { table, column })
      if (stored !== value) (next ??= [...row])[i] = stored
    }
    return next ?? row
  }

  #storedInsert(node: InsertNode): InsertNode {
    const values = mapPreserve(node.values, (row) => this.#storedRow(row, node.columns, node.table))
    const action = node.onConflict?.action
    const set = typeof action === "object" ? this.#storedSet(action.set, node.table) : undefined
    const sameSet = typeof action !== "object" || set === action.set
    if (values === node.values && sameSet) return node
    return Object.freeze({
      ...node,
      values,
      ...(sameSet ? {} : { onConflict: { ...node.onConflict!, action: { set: set! } } }),
    })
  }

  #found(
    ref: Pick<ColumnRefNode, "column" | "table">,
  ): { def: ColumnDef; label: string } | undefined {
    const table = ref.table === "excluded" ? (this.#inserted ?? ref.table) : ref.table
    const found = resolveColumn(this.#scopes, table, ref.column, (s, c) =>
      s.kind === "table" ? Object.hasOwn(s.table.columns, c) : false,
    )
    if (found.kind !== "source" || found.source.kind !== "table") return undefined
    const { name } = found.source
    const { columns } = found.source.table
    if (!Object.hasOwn(columns, ref.column)) return undefined
    return { def: columns[ref.column]!._def, label: `${name}.${ref.column}` }
  }

  #columnOf(
    ref: Pick<ColumnRefNode, "column" | "table">,
  ): { codec: ParamNode["codec"]; dataType: string; label: string } | undefined {
    const found = this.#found(ref)
    if (found === undefined) return undefined
    const { def, label } = found
    if (def.codec === undefined && !this.#typed) return undefined
    return { codec: def.codec, dataType: def.dialectTypes?.mssql ?? def.dataType, label }
  }

  /** `operand` with what the column it is compared with says about it. */
  #tied(operand: ExpressionNode, against: ExpressionNode): ExpressionNode {
    const typed = this.#annotated(operand, against)
    if (!this.#marks || typed.type !== "param" || against.type !== "column_ref") return typed
    return this.#markedBy(this.#found(against)?.def, typed)
  }

  #arrayType(expr: ExpressionNode, values: readonly ExpressionNode[]): string | undefined {
    if (!this.#arrays || expr.type !== "column_ref") return undefined
    const plain = values.every(
      (v) =>
        v.type === "param" &&
        v.castType === undefined &&
        !isPlaceholder(v.value) &&
        !(v.value instanceof LateValue),
    )
    const found = plain ? this.#found(expr) : undefined
    return found && arrayElementType(found.def)
  }

  #annotated(
    value: ExpressionNode,
    against: Pick<ColumnRefNode, "column" | "table"> | ExpressionNode,
  ): ExpressionNode {
    if (value.type === "tuple" && "type" in against && against.type === "tuple") {
      const elements = value.elements.map((element, i) => {
        const other = against.elements[i]
        return other === undefined ? element : this.#annotated(element, other)
      })
      return elements.every((element, i) => element === value.elements[i])
        ? value
        : Object.freeze({ ...value, elements })
    }
    const operand = this.#stored(value, against)
    if (operand.type !== "param") return operand
    const empty = operand.value === null
    if (empty && !this.#typed) return operand
    if (operand.codec !== undefined && !this.#typed) return operand
    if ("type" in against && against.type === "collate") {
      return this.#annotated(operand, against.expr)
    }
    if ("type" in against && against.type !== "column_ref") return operand
    const found = this.#columnOf(against as Pick<ColumnRefNode, "column" | "table">)
    if (found === undefined) return operand
    const type =
      this.#typed && operand.paramType === undefined ? paramTypeOf(found.dataType) : undefined
    // SQL Server converts an untyped NULL to every type but varbinary.
    const paramType = empty && type?.kind !== "varbinary" ? undefined : type
    const codec =
      !empty && operand.codec === undefined && found.codec !== jsonCodec ? found.codec : undefined
    if (codec === undefined && paramType === undefined) return operand
    return Object.freeze({
      ...operand,
      ...(codec === undefined ? {} : { codec, column: found.label }),
      ...(paramType === undefined ? {} : { paramType }),
    })
  }

  /** The pattern of a LIKE and the operand of IS DISTINCT FROM: marked, not encoded. */
  #matched(node: BinaryOpNode): BinaryOpNode {
    if (!this.#marks || !MATCHES.has(node.op) || node.left.type !== "column_ref") return node
    const right = this.#markedBy(this.#found(node.left)?.def, node.right)
    return right === node.right ? node : Object.freeze({ ...node, right })
  }

  override visitExpression(expr: ExpressionNode): ExpressionNode {
    const visited = super.visitExpression(expr)
    switch (visited.type) {
      case "binary_op": {
        if (!COMPARISONS.has(visited.op)) return this.#matched(visited)
        const right = this.#tied(visited.right, visited.left)
        const left = this.#tied(visited.left, visited.right)
        if (right === visited.right && left === visited.left) return visited
        return Object.freeze({ ...visited, left, right })
      }
      case "between": {
        const low = this.#tied(visited.low, visited.expr)
        const high = this.#tied(visited.high, visited.expr)
        if (low === visited.low && high === visited.high) return visited
        return Object.freeze({ ...visited, low, high })
      }
      case "in": {
        if (!Array.isArray(visited.values)) return visited
        let changed = false
        const values = (visited.values as ExpressionNode[]).map((v) => {
          const next = this.#tied(v, visited.expr)
          if (next !== v) changed = true
          return next
        })
        const arrayType = this.#arrayType(visited.expr, values)
        if (arrayType !== undefined) return Object.freeze({ ...visited, values, arrayType })
        return changed ? Object.freeze({ ...visited, values }) : visited
      }
      case "json_from":
        this.json = true
        return visited
      default:
        return visited
    }
  }
}

/**
 * Gives every parameter that is compared with, or written to, a known column the codec of that
 * column, and on SQL Server the type of it. With `marks`, a parameter tied to a column that is not
 * sensitive is marked `visible`. With `inList: "array"` a list of values gets the array type of its
 * column on PostgreSQL. Prepares the `json_from` queries of the statement. `functions` says whether
 * it met a table function.
 */
export function annotateParams<N extends ASTNode>(
  node: N,
  tables: CodecTables,
  dialect?: SQLDialect,
  marks = false,
  inList: InList = "values",
  mariadb = false,
): { readonly node: N; readonly functions: boolean } {
  const pass = new Annotate(tables, dialect, marks, inList)
  const annotated = pass.visitNode(node) as N
  return {
    node: pass.json ? resolveJsonQueries(annotated, tables, dialect ?? "pg", mariadb) : annotated,
    functions: pass.functions,
  }
}
