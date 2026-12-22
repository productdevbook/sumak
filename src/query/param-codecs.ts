import type {
  ASTNode,
  BinaryOpNode,
  CallRules,
  CTENode,
  ColumnRefNode,
  DeleteNode,
  ExpressionNode,
  FunctionCallNode,
  InsertNode,
  KnownArgument,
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
import { exactTotalCodec, jsonCodec, totalCodec } from "../schema/codec.ts"
import type { Codec } from "../schema/codec.ts"
import type { ColumnBuilder, ColumnDef } from "../schema/column.ts"
import { paramTypeOf } from "../schema/param-type.ts"
import type { SQLDialect } from "../types.ts"
import { resolveJsonQueries } from "./json-queries.ts"
import { NO_FRAME, OutputTags } from "./output-tags.ts"
import type { Frame, OutputTag } from "./output-tags.ts"
import { cteNames, findTable, resolveColumn, scopeOf, statementRefs } from "./scope-resolve.ts"
import type { Scope as ScopeOf } from "./scope-resolve.ts"
import { castTypeOf, unnestTypes } from "./unnest.ts"
import { bareOf } from "./unqualify.ts"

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

const ARRAY_OPERATORS: ReadonlySet<string> = new Set(["@>", "<@", "&&"])
const ARITHMETIC: ReadonlySet<string> = new Set(["+", "-", "*", "/", "%"])
const NUMBER = /^(?:int[248]|float[48]|real|double precision|numeric|decimal)$/i

/** Statements that have sources of their own. */
type Statement = SelectNode | InsertNode | UpdateNode | DeleteNode | MergeNode

const isValue = (expr: ExpressionNode): boolean => expr.type === "param" || expr.type === "literal"

/**
 * True when `expr` holds values of one column or none of its own: the column, a one-column
 * subquery, or an aggregate, `coalesce()` or `nullif()` of it.
 */
function isOfOneColumn(expr: ExpressionNode | undefined): expr is ExpressionNode {
  switch (expr?.type) {
    case "column_ref":
    case "subquery":
      return true
    case "collate":
      return isOfOneColumn(expr.expr)
    case "function_call": {
      const [first, ...rest] = expr.args
      if (!isOfOneColumn(first)) return false
      if (expr.rules !== undefined) return expr.rules.result === "argument"
      const name = expr.name.toUpperCase()
      if (name === "MIN" || name === "MAX" || name === "SUM") return true
      return (name === "COALESCE" || name === "NULLIF") && rest.every(isValue)
    }
    default:
      return false
  }
}

/** The functions whose further arguments are compared with, or stand in for, the first one. */
const LIKE_THE_FIRST: ReadonlySet<string> = new Set(["COALESCE", "NULLIF", "LAG", "LEAD"])

type Found = { readonly def: ColumnDef; readonly label: string }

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
  /** The client types every parameter itself, so each gets a cast to the type of its column. */
  readonly #casts: boolean
  readonly #marks: boolean
  readonly #arrays: boolean
  readonly #pg: boolean
  readonly #dialect: SQLDialect | undefined
  readonly #engine: string | undefined
  readonly #scopes: Scope[] = []
  /** The statement of each scope, and its frame once a value needed it. */
  readonly #statements: { readonly node: Statement; frame?: Frame }[] = []
  #outputTags: OutputTags | undefined
  /** The target of the INSERT being visited: `excluded` has its columns. */
  #inserted: string | undefined
  /** The qualifier the columns of the outermost statement lose on the way, as `unqualify` does it. */
  #alias: string | undefined
  /** The column looked up last, so every value of one `IN` list shares a lookup. */
  #lastRef: object | undefined
  #lastFound: Found | undefined
  functions = false
  /** The statement has a `json_from`, which `resolveJsonQueries` has to prepare. */
  json = false

  constructor(
    tables: CodecTables,
    dialect: SQLDialect | undefined,
    marks: boolean,
    inList: InList,
    mariadb: boolean,
    casts: boolean,
    alias: string | undefined,
  ) {
    super()
    this.#alias = alias
    this.#tables = tables
    this.#typed = dialect === "mssql"
    this.#casts = casts
    this.#marks = marks
    this.#pg = dialect === "pg"
    this.#dialect = dialect
    this.#engine = mariadb ? "mariadb" : dialect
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

  #within<N>(scope: Scope, node: Statement, visit: () => N): N {
    this.#scopes.push(scope)
    this.#statements.push({ node })
    this.#lastRef = undefined
    try {
      return visit()
    } finally {
      this.#lastRef = undefined
      this.#scopes.pop()
      this.#statements.pop()
    }
  }

  /** The frame of the innermost statement, with what its derived tables and CTEs return. */
  #frame(tags: OutputTags): Frame {
    let outer = NO_FRAME
    for (const statement of this.#statements) {
      statement.frame ??= frameOf(statement.node, tags, outer)
      outer = statement.frame
    }
    return outer
  }

  /** The column an expression takes its values from, when it is not a plain one of a table. */
  #tagOf(expr: ExpressionNode): OutputTag | undefined {
    if (!isOfOneColumn(expr)) return undefined
    const tag = this.#outputTag(expr)
    return tag?.def === undefined ? undefined : tag
  }

  #outputTag(expr: ExpressionNode): OutputTag | undefined {
    this.#outputTags ??= new OutputTags(this.#tables, this.#dialect ?? "pg")
    return this.#outputTags.of(expr, this.#frame(this.#outputTags))
  }

  /** The values of a call that brings its own rules, typed by them. */
  #byRules(call: FunctionCallNode, bind: NonNullable<CallRules["bind"]>): FunctionCallNode {
    const open = (arg: ExpressionNode): arg is ParamNode =>
      arg.type === "param" && arg.castType === undefined
    if (!call.args.some(open)) return call
    let like: KnownArgument | undefined
    for (const arg of call.args) {
      const tag = arg.type === "param" ? undefined : this.#outputTag(arg)
      if (tag === undefined || (tag.def === undefined && tag.codec === undefined)) continue
      like = { dataType: tag.def?.dialectTypes?.pg ?? tag.def?.dataType, codec: tag.codec }
      break
    }
    const args = call.args.map((arg) => (open(arg) ? bind(arg, like) : arg))
    return Object.freeze({ ...call, args })
  }

  override visitSelect(node: SelectNode): SelectNode {
    node.guard?.(
      node,
      this.#statements.map((s) => s.node),
      this.#engine,
    )
    return this.#within(this.#scopeOf(node), node, () => super.visitSelect(node))
  }

  override visitUpdate(node: UpdateNode): UpdateNode {
    const table = node.table.alias ?? node.table.name
    return this.#within(this.#scopeOf(node), node, () => {
      const visited = super.visitUpdate(node)
      const stored = this.#storedSet(visited.set, node.table)
      if (!this.#ties && !this.#marks) {
        return stored === visited.set ? visited : Object.freeze({ ...visited, set: stored })
      }
      let changed = false
      const set = stored.map((s) => {
        const typed = this.#typedFor(s.value, table, s.column)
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
    return this.#within(this.#scopeOf(node), node, () => super.visitDelete(node))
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
    return this.#within(scope, node, () => {
      const outer = this.#inserted
      this.#inserted = table
      let visited: InsertNode
      try {
        visited = this.#upsert(this.#storedInsert(super.visitInsert(node)))
      } finally {
        this.#inserted = outer
      }
      const ties = this.#ties && node.unnest === undefined
      if (!this.#ties && !this.#marks) return this.#unnested(visited, scope)
      let changed = false
      const conflict = visited.onConflict
      if (this.#ties && conflict !== undefined && conflict.action !== "nothing") {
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
          const typed = ties ? this.#annotated(value, { table, column }) : value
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
    return this.#within(scope, node, () => {
      const visited = super.visitMerge(node)
      if (!this.#pg && !this.#marks && !this.#ties) return visited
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

  /** Whether a written value needs to know its column. */
  get #ties(): boolean {
    return this.#typed || this.#casts
  }

  #typedFor(value: ExpressionNode, table: string, column: string | undefined): ExpressionNode {
    return this.#ties && column !== undefined ? this.#annotated(value, { table, column }) : value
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

  #found(ref: Pick<ColumnRefNode, "column" | "table">): Found | undefined {
    if (this.#lastRef === ref) return this.#lastFound
    this.#lastFound = this.#lookUp(ref)
    this.#lastRef = ref
    return this.#lastFound
  }

  #lookUp(ref: Pick<ColumnRefNode, "column" | "table">): Found | undefined {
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
    return this.#cast(this.#encoded(value, against), against)
  }

  /** `value` with a cast to the type of what it meets, for a client that types parameters itself. */
  #cast(
    value: ExpressionNode,
    against: Pick<ColumnRefNode, "column" | "table"> | ExpressionNode,
  ): ExpressionNode {
    if (!this.#casts || value.type !== "param" || value.castType !== undefined) return value
    const castType = this.#castFor(against)
    return castType === undefined ? value : Object.freeze({ ...value, castType })
  }

  #castFor(against: Pick<ColumnRefNode, "column" | "table"> | ExpressionNode): string | undefined {
    if ("type" in against) {
      if (against.type === "collate") return this.#castFor(against.expr)
      if (against.type !== "column_ref" || !this.#found(against)) {
        const tag = isOfOneColumn(against) ? this.#outputTag(against) : undefined
        if (tag?.codec === totalCodec || tag?.codec === exactTotalCodec) return "numeric"
        const type = tag?.def && castTypeOf(tag.def)
        // A sum is wider than its column, and is compared with any number.
        return type !== undefined && NUMBER.test(type) ? "numeric" : type
      }
    }
    const def = this.#found(against as Pick<ColumnRefNode, "column" | "table">)?.def
    return def && castTypeOf(def)
  }

  #encoded(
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
      return this.#encoded(operand, against.expr)
    }
    if ("type" in against && (against.type !== "column_ref" || !this.#found(against))) {
      return this.#likeValuesOf(operand, against)
    }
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

  /** `operand` encoded like the values of an expression, which has no column of a table itself. */
  #likeValuesOf(operand: ParamNode, against: ExpressionNode): ExpressionNode {
    if (operand.codec !== undefined) return operand
    const tag = this.#tagOf(against)
    const type = this.#typed && tag !== undefined ? expressionParamType(tag) : undefined
    if (operand.value === null) {
      return type?.kind === "varbinary" ? Object.freeze({ ...operand, paramType: type }) : operand
    }
    const codec = tag?.codec === jsonCodec ? undefined : tag?.codec
    const affinity = this.#dialect === "sqlite" ? affinityOf(operand.value, codec) : undefined
    if (codec === undefined && type === undefined && affinity === undefined) return operand
    const label = tag?.table === undefined ? tag?.column : `${tag.table}.${tag.column}`
    return Object.freeze({
      ...operand,
      ...(codec === undefined ? {} : { codec, ...(label ? { column: label } : {}) }),
      ...(type === undefined || operand.paramType !== undefined ? {} : { paramType: type }),
      ...(affinity === undefined ? {} : { affinity }),
    })
  }

  /**
   * `nullif()` compares its second argument with the first. On SQLite the values that stand in for
   * the first argument need its type too, for what the result is compared with.
   */
  #calls(call: FunctionCallNode): FunctionCallNode {
    if (call.rules !== undefined) {
      const { bind } = call.rules
      return this.#pg && bind !== undefined ? this.#byRules(call, bind) : call
    }
    const name = call.name.toUpperCase()
    const [first] = call.args
    if (first === undefined || !LIKE_THE_FIRST.has(name)) return call
    if (this.#casts) return this.#castCall(call, first, name)
    if (name !== "NULLIF" && this.#dialect !== "sqlite") return call
    const args = call.args.map((arg, i) => {
      if (i === 0 || arg.type !== "param" || arg.value === null) return arg
      if (i === 1 && (name === "LAG" || name === "LEAD")) return arg
      const encoded = name === "NULLIF" ? this.#annotated(arg, first) : arg
      if (this.#dialect !== "sqlite" || encoded.type !== "param") return encoded
      const affinity = affinityOf(encoded.value, this.#tagOf(first)?.codec)
      return affinity === undefined || encoded.affinity !== undefined
        ? encoded
        : Object.freeze({ ...encoded, affinity })
    })
    return args.every((arg, i) => arg === call.args[i]) ? call : Object.freeze({ ...call, args })
  }

  #castCall(call: FunctionCallNode, first: ExpressionNode, name: string): FunctionCallNode {
    const args = mapPreserve(call.args, (arg) => {
      if (arg === first) return arg
      const offset = arg === call.args[1] && (name === "LAG" || name === "LEAD")
      if (offset) return arg
      return name === "NULLIF" ? this.#annotated(arg, first) : this.#cast(arg, first)
    })
    return args === call.args ? call : Object.freeze({ ...call, args })
  }

  /** The pattern of a LIKE and the operand of IS DISTINCT FROM: marked, not encoded. */
  #matched(node: BinaryOpNode): BinaryOpNode {
    if (node.left.type !== "column_ref") return node
    let { right } = node
    if (MATCHES.has(node.op)) {
      right = this.#markedBy(this.#found(node.left)?.def, right)
      if (node.op.startsWith("IS")) right = this.#cast(right, node.left)
    } else if (this.#casts && ARRAY_OPERATORS.has(node.op)) {
      if (this.#castFor(node.left)?.endsWith("[]")) right = this.#cast(right, node.left)
    } else if (this.#casts && ARITHMETIC.has(node.op)) {
      const text = right.type === "param" && typeof right.value === "string"
      if (text && NUMBER.test(this.#castFor(node.left) ?? "")) right = this.#cast(right, node.left)
    }
    return right === node.right ? node : Object.freeze({ ...node, right })
  }

  override visitExpression(expr: ExpressionNode): ExpressionNode {
    const alias = this.#alias
    if (alias !== undefined && this.#statements.length === 1) {
      if (expr.type === "raw") {
        this.#alias = undefined
        const visited = super.visitExpression(expr)
        this.#alias = alias
        return visited
      }
      const bare = bareOf(expr, alias, this.#statements[0]!.node.type)
      if (bare !== expr) return Object.freeze(bare)
    }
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
        const given = this.#casts ? (visited.values as ExpressionNode[]) : values
        const arrayType = this.#arrayType(visited.expr, given)
        if (arrayType !== undefined) return Object.freeze({ ...visited, values, arrayType })
        return changed ? Object.freeze({ ...visited, values }) : visited
      }
      case "function_call":
        return this.#calls(visited)
      case "json_from":
        this.json = true
        return visited
      default:
        return visited
    }
  }
}

function frameOf(node: Statement, tags: OutputTags, outer: Frame): Frame {
  const frame = tags.frame(node, statementRefs(node), outer)
  if (node.type === "merge") {
    const { sources } = frame.scopes.at(-1)!
    const { source, sourceAlias } = node
    if (source.type === "table_ref") {
      const known = sources.get(source.alias ?? source.name)
      if (known !== undefined) sources.set(sourceAlias, known)
    } else {
      const outputs = tags.select(source.query, { ctes: frame.ctes, scopes: [] })
      sources.set(sourceAlias, { kind: "derived", outputs })
    }
  }
  return frame
}

/** The type of a parameter next to an expression, which can hold a longer text than its column. */
function expressionParamType(tag: OutputTag): ParamNode["paramType"] {
  if (tag.def === undefined) return undefined
  const type = paramTypeOf(tag.def.dialectTypes?.mssql ?? tag.def.dataType)
  // A sum read as a number is compared with any number, and a bigint parameter holds no fraction.
  if (type?.kind === "bigint" && tag.codec?.name === "number") return undefined
  return type?.kind === "bigint" || type?.kind === "datetime2" || type?.kind === "varbinary"
    ? type
    : undefined
}

/** What SQLite has to cast a value to that is bound as decimal text. */
function affinityOf(value: unknown, codec: Codec | undefined): ParamNode["affinity"] {
  if (typeof value === "bigint" || codec?.name.startsWith("bigint")) return "integer"
  return codec?.name.startsWith("numeric") && typeof value !== "number" ? "numeric" : undefined
}

/**
 * Gives every parameter that is compared with, or written to, a known column the codec of that
 * column, and on SQL Server the type of it. A column of a derived table or a CTE counts, and so
 * does `min()`, `max()`, `sum()`, `coalesce()` or `nullif()` of one column. With `marks`, a
 * parameter tied to a column that is not sensitive is marked `visible`. With `inList: "array"` a
 * list of values gets the array type of its column on PostgreSQL. With `casts` a parameter is cast
 * to the type of its column on PostgreSQL. With `alias` the columns lose that qualifier, as
 * `unqualify` takes it off. Prepares the `json_from` queries of the statement. `functions` says
 * whether it met a table function.
 */
export function annotateParams<N extends ASTNode>(
  node: N,
  tables: CodecTables,
  dialect?: SQLDialect,
  marks = false,
  inList: InList = "values",
  mariadb = false,
  casts = false,
  alias?: string,
): { readonly node: N; readonly functions: boolean } {
  const pass = new Annotate(tables, dialect, marks, inList, mariadb, casts, alias)
  const annotated = pass.visitNode(node) as N
  return {
    node: pass.json ? resolveJsonQueries(annotated, tables, dialect ?? "pg", mariadb) : annotated,
    functions: pass.functions,
  }
}
