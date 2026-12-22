import { param as rawParam } from "../ast/expression.ts"
import type {
  ConflictKey,
  DeleteNode,
  ExplainNode,
  ExpressionNode,
  InsertNode,
  JoinNode,
  MergeNode,
  OrderByNode,
  SelectNode,
  SourceNode,
  TableRefNode,
  UpdateNode,
} from "../ast/nodes.ts"
import { ASTWalker } from "../ast/walker.ts"
import type { PlaceholderMarker } from "../builder/compiled.ts"
import type { CompiledQueryFn } from "../builder/compiled.ts"
import { ExplainBuilder } from "../builder/explain.ts"
import { compiledFor } from "../builder/runners.ts"
import {
  runExecute,
  runFirst,
  runOne,
  runQuery,
  runStream,
  MissingDriverError,
} from "../driver/execute.ts"
import type { OneOptions, RunOptions, StreamOptions, SumakExecutor } from "../driver/execute.ts"
import { validatedRow, validatedRows } from "../driver/row-validation.ts"
import type { ExecuteResult } from "../driver/types.ts"
import {
  EmptyQueryError,
  ConflictingClausesError,
  UnknownColumnError,
  GeneratedColumnError,
  NoReturningError,
  InvalidArgumentError,
  InvalidParameterError,
} from "../errors.ts"
import { LateValue, lateDefaultsActive, withLateDefaults } from "../plugin/late-bound.ts"
import type { Problem } from "../problem.ts"
import type { Codec } from "../schema/codec.ts"
import type { ColumnBuilder } from "../schema/column.ts"
import type { StandardSchemaV1 } from "../schema/standard-schema.ts"
import type { IndexDef, TableConstraints } from "../schema/table.ts"
import type { ColumnType, InsertType, SelectType, UpdateType } from "../schema/types.ts"
import type { CompiledQuery } from "../types.ts"
import { parseTableRef } from "../utils/table-ref.ts"
import type { QueryContext } from "./context.ts"
import { compileDraft, rowQuery } from "./draft.ts"
import type { Draft } from "./draft.ts"
import type { ExpressionLike } from "./expression.ts"
import { Aliased, OrderTerm, isExpressionValue, orderNode, withAlias } from "./expression.ts"
import { deepFreeze } from "./freeze.ts"
import type { ScopeRef, ScopeSource } from "./known-columns.ts"
import { assertColumnNames } from "./known-columns.ts"
import type { Tables } from "./scope.ts"
import { tableProxies } from "./scope.ts"
import { DerivedTable } from "./select.ts"

export type { SoftDeleteConfig } from "./context.ts"

/** The context every write builder carries: the one `QueryContext`. */
export type WriteContext = QueryContext

/** What `returning()` holds before it is called. */
export type NoReturning = never

export type Base<O> = [O] extends [never] ? {} : O

type ReturnsRows<O> = [O] extends [never]
  ? Problem<"many(), one() and first() need .returning(...) first">
  : unknown

export type Returned<O> = ReturnsRows<O>

export type FieldTypes<R> = {
  [K in keyof R]: R[K] extends { readonly __type: infer T } ? T : never
}

export type AliasedFields<A extends readonly Aliased<unknown, string>[]> = {
  [I in A[number] as I["alias"]]: I["__type"]
}

export type Predicate<S> =
  | ((tables: Tables<S>) => ExpressionLike<boolean | null>)
  | ExpressionLike<boolean | null>

/** A value a write accepts: the column's own type, an expression of it, or a compiled-query placeholder. */
export type Val<T> = T | ExpressionLike<T> | PlaceholderMarker

type Defined<T> = Exclude<T, undefined>

type RequiredKeys<Tbl> = {
  [K in keyof Tbl]: [InsertType<Tbl[K]>] extends [never]
    ? never
    : undefined extends InsertType<Tbl[K]>
      ? never
      : K
}[keyof Tbl]

type OptionalKeys<Tbl> = {
  [K in keyof Tbl]: [InsertType<Tbl[K]>] extends [never]
    ? never
    : undefined extends InsertType<Tbl[K]>
      ? K
      : never
}[keyof Tbl]

type WritableKeys<Tbl> = {
  [K in keyof Tbl]: [UpdateType<Tbl[K]>] extends [never] ? never : K
}[keyof Tbl]

export type InsertColumns<Tbl> = {
  [K in keyof Tbl]: [InsertType<Tbl[K]>] extends [never] ? never : K
}[keyof Tbl] &
  string

// The bound `keyof Tbl` keeps the declaration and the JSDoc of the column on the key. `& {}` keeps
// the alias out of errors: a missing column is "required in type '{ name: ... }'".
type RequiredValues<Tbl, K extends keyof Tbl> = { [C in K]: Val<InsertType<Tbl[C]>> } & {}
type OptionalValues<Tbl, K extends keyof Tbl> = { [C in K]?: Val<Defined<InsertType<Tbl[C]>>> } & {}
type Assignments<Tbl, K extends keyof Tbl> = { [C in K]?: Val<Defined<UpdateType<Tbl[C]>>> }

/** A row for INSERT: required columns must be there, generated columns cannot be. */
export type InsertRow<Tbl> = RequiredValues<Tbl, RequiredKeys<Tbl>> &
  OptionalValues<Tbl, OptionalKeys<Tbl>>

/**
 * The tables of `DB` as an insert with `OVERRIDING SYSTEM VALUE` sees them: a
 * `generatedAlwaysAsIdentity()` column of `T` may be given.
 */
export type WithSystemOverride<DB, T extends keyof DB> = {
  [K in keyof DB]: K extends T
    ? {
        [C in keyof DB[K]]: DB[K][C] extends { readonly __always: true }
          ? ColumnType<SelectType<DB[K][C]>, SelectType<DB[K][C]> | undefined, never>
          : DB[K][C]
      }
    : DB[K]
}

/** The assignments of an UPDATE: any writable column. */
export type UpdateRow<Tbl> = Assignments<Tbl, WritableKeys<Tbl>>

/** The row type of a query that feeds `INSERT ... SELECT`: the same columns the list names, each of a fitting type. */
export type FitsInsert<Tbl, K extends string, R> = [Exclude<keyof R & string, K>] extends [never]
  ? [Exclude<RequiredKeys<Tbl> & string, K>] extends [never]
    ? [Exclude<K, keyof R & string>] extends [never]
      ? [BadColumns<Tbl, K, R>] extends [never]
        ? unknown
        : Problem<`the query's column "${BadColumns<Tbl, K, R>}" does not fit the table`>
      : Problem<`the query does not select "${Exclude<K, keyof R & string>}"`>
    : Problem<`the column list is missing the required "${Exclude<RequiredKeys<Tbl> & string, K>}"`>
  : Problem<`the query selects "${Exclude<keyof R & string, K>}", which is not in the column list`>

type BadColumns<Tbl, K extends string, R> = {
  [P in K]: P extends keyof Tbl
    ? P extends keyof R
      ? [R[P]] extends [Defined<InsertType<Tbl[P]>>]
        ? never
        : P
      : P
    : P
}[K]

export { deepFreeze }

export function nameNode(name: string): ExpressionNode {
  return Object.freeze({ type: "column_ref", column: name, table: undefined })
}

export function and(
  left: ExpressionNode | undefined,
  op: "AND" | "OR",
  right: ExpressionNode,
): ExpressionNode {
  return left ? Object.freeze({ type: "binary_op", op, left, right }) : right
}

/** The table a write targets, as far as the schema describes it; `undefined` when it is not in the schema. */
export interface WriteTarget {
  readonly table: string
  readonly columns: Readonly<Record<string, ColumnBuilder<any, any, any>>>
  readonly constraints?: TableConstraints
  readonly indexes?: readonly IndexDef[]
}

export function writeTarget(ctx: QueryContext, ref: TableRefNode): WriteTarget | undefined {
  const tables = ctx.schema?.normalized
  if (!tables) return undefined
  const key = ref.schema ? `${ref.schema}.${ref.name}` : ref.name
  const found = Object.hasOwn(tables, key) ? tables[key] : undefined
  return found
    ? {
        table: ref.name,
        columns: found.columns,
        constraints: found.constraints,
        indexes: found.indexes,
      }
    : undefined
}

/** The primary key columns of the schema, empty when the table has none. */
export function primaryKeyOf(target: WriteTarget): string[] {
  const own = Object.entries(target.columns).flatMap(([c, b]) => (b._def.isPrimaryKey ? [c] : []))
  if (own.length > 0) return own
  const key = target.constraints?.primaryKey
  return key === undefined ? [] : [...("columns" in key ? key.columns : key)]
}

/** Every unique key the schema declares, and what keeps a MERGE from matching on it. */
export function conflictKeysOf(target: WriteTarget): ConflictKey[] {
  const primary = primaryKeyOf(target)
  const key = (columns: readonly string[], problem?: ConflictKey["problem"]): ConflictKey => {
    const defs = columns.map((c) => columnOf(target, c)?._def)
    const nullable = columns.some((c, i) => !primary.includes(c) && defs[i]?.isNotNull !== true)
    const found = problem ?? (nullable ? "nullable" : undefined)
    return {
      columns: [...columns],
      identity: columns.filter(
        (_, i) =>
          defs[i]?.identity !== undefined || /^(?:big)?serial$/.test(defs[i]?.dataType ?? ""),
      ),
      ...(found === undefined ? {} : { problem: found }),
    }
  }
  const keys = primary.length > 0 ? [key(primary)] : []
  for (const [column, builder] of Object.entries(target.columns)) {
    if (builder._def.isUnique) keys.push(key([column]))
  }
  for (const unique of target.constraints?.uniques ?? []) {
    keys.push(key("columns" in unique ? unique.columns : unique))
  }
  for (const index of target.indexes ?? []) {
    if (!index.unique) continue
    const columns = index.columns.map((c) => (typeof c === "string" ? c : c.column))
    if (columns.some((c) => c === undefined)) keys.push({ ...key([]), problem: "expression" })
    else keys.push(key(columns as string[], index.where === undefined ? undefined : "filtered"))
  }
  return keys
}

/** What `from()` and `using()` take: a table name with an optional alias, or a named query. */
export function sourceOf(
  table: unknown,
  alias: string | undefined,
  aliases: readonly string[],
  method: "from" | "using",
): { node: SourceNode; name: string } {
  let node: SourceNode
  let name: string
  if (table instanceof DerivedTable) {
    node = table.node
    name = table.alias
  } else if (typeof table === "string") {
    const ref = Object.freeze(parseTableRef(table, alias))
    node = ref
    name = ref.alias ?? ref.name
  } else {
    throw new InvalidArgumentError(
      `.${method}() takes a table name, db.values(), or a query or a table function named with .as().`,
    )
  }
  if (aliases.includes(name)) {
    throw new ConflictingClausesError(
      `"${name}" is already in this statement: give the ${method.toUpperCase()} table another name.`,
    )
  }
  return { node, name }
}

/** A source after the first one; the statement holds it with its joins, so their order is kept. */
export function furtherSource(table: SourceNode): JoinNode {
  return Object.freeze({ type: "join", joinType: "CROSS", table })
}

function outputNames(ctx: QueryContext, source: SourceNode): readonly string[] {
  if (source.type === "values_clause") return source.columnAliases
  if (source.type === "table_function") return source.columns
  if (source.type === "table_ref") return Object.keys(writeTarget(ctx, source)?.columns ?? {})
  return source.query.columns.flatMap((c) =>
    "alias" in c && c.alias !== undefined ? [c.alias] : c.type === "column_ref" ? [c.column] : [],
  )
}

/** Names the table of a bare `returning("column")` that a source has too, or has alone. */
export function qualifyReturning(
  ctx: QueryContext,
  table: TableRefNode,
  returning: readonly ExpressionNode[],
  sources: readonly SourceNode[],
): ExpressionNode[] {
  const target = writeTarget(ctx, table)
  if (target === undefined) return [...returning]
  return returning.map((node) => {
    if (node.type !== "column_ref" || node.table !== undefined) return node
    const source = sources.find((s) => outputNames(ctx, s).includes(node.column))
    if (source === undefined) return node
    const owner = columnOf(target, node.column) === undefined ? source : table
    const name = owner.type === "table_ref" ? (owner.alias ?? owner.name) : owner.alias
    return Object.freeze({ ...node, table: name })
  })
}

function columnOf(target: WriteTarget, column: string): ColumnBuilder<any, any, any> | undefined {
  return Object.hasOwn(target.columns, column) ? target.columns[column] : undefined
}

/**
 * A value of a write as an AST node: an expression goes in as itself, anything else is bound
 * with the codec of the column it is written to.
 */
export function valueNode(value: unknown, target?: WriteTarget, column?: string): ExpressionNode {
  if (isExpressionValue(value)) return value.node
  if (target !== undefined && column !== undefined) {
    const def = columnOf(target, column)?._def
    if (def?.codec !== undefined) {
      return Object.freeze(rawParam(0, value, def.codec, `${target.table}.${column}`))
    }
  }
  return Object.freeze(rawParam(0, value))
}

/** One row of an INSERT; the rows of one shape share `columns`. */
export interface RowCells {
  readonly columns: readonly string[]
  readonly cells: readonly ExpressionNode[]
}

interface CellColumn {
  readonly name: string
  readonly codec: Codec | undefined
  readonly label: string | undefined
}

/** Reads row objects into cells; what the schema says of a column is looked up once for all rows. */
export function rowReader(target: WriteTarget | undefined): (row: object) => RowCells {
  const known = new Map<string, CellColumn>()
  const columnFor = (name: string): CellColumn => {
    let column = known.get(name)
    if (column === undefined) {
      checkWritable(target, name, true)
      const codec = target === undefined ? undefined : columnOf(target, name)?._def.codec
      const label = codec === undefined ? undefined : `${target!.table}.${name}`
      column = { name, codec, label }
      known.set(name, column)
    }
    return column
  }
  let shape: readonly CellColumn[] = []
  let columns: readonly string[] = []
  return (row) => {
    const cells: ExpressionNode[] = []
    let own: CellColumn[] | undefined
    for (const name of Object.keys(row)) {
      const value = (row as Readonly<Record<string, unknown>>)[name]
      if (value === undefined) continue
      let column = own === undefined ? shape[cells.length] : undefined
      if (column?.name !== name) {
        own ??= shape.slice(0, cells.length)
        column = columnFor(name)
        own.push(column)
      }
      cells.push(cellNode(value, column))
    }
    if (own === undefined && cells.length < shape.length) own = shape.slice(0, cells.length)
    if (own !== undefined) {
      shape = own
      columns = own.map((column) => column.name)
    }
    return { columns, cells }
  }
}

/** Not frozen: `build()` freezes the statement before code outside sumak can hold it. */
function cellNode(value: unknown, { codec, label }: CellColumn): ExpressionNode {
  if (isExpressionValue(value)) return value.node
  return codec === undefined ? rawParam(0, value) : rawParam(0, value, codec, label)
}

/**
 * Refuses a column the schema does not have, or one the database computes. An identity-always
 * column passes when `identityOk` is set, for the INSERT that checks `OVERRIDING SYSTEM VALUE`
 * when it is built.
 */
export function checkWritable(
  target: WriteTarget | undefined,
  column: string,
  identityOk = false,
): void {
  if (target === undefined) return
  const def = columnOf(target, column)
  if (def === undefined) {
    throw new UnknownColumnError({
      table: target.table,
      column,
      known: Object.keys(target.columns),
    })
  }
  if (def._def.isGenerated || (def._def.identity?.kind === "always" && !identityOk)) {
    throw new GeneratedColumnError({ table: target.table, column })
  }
}

/** Refuses an INSERT that writes an identity-always column without `OVERRIDING SYSTEM VALUE`. */
export function checkIdentityWrites(
  target: WriteTarget | undefined,
  columns: readonly string[],
  overriding: "SYSTEM" | "USER" | undefined,
): void {
  if (target === undefined || overriding === "SYSTEM") return
  for (const column of columns) checkWritable(target, column)
}

type Thunk = "defaultFn" | "onUpdateFn"

const thunksOf = new WeakMap<WriteTarget["columns"], Readonly<Record<Thunk, readonly string[]>>>()

/** The columns of `target` an application function fills in. */
export function thunkColumns(target: WriteTarget | undefined, kind: Thunk): readonly string[] {
  if (target === undefined) return []
  const { columns } = target
  let found = thunksOf.get(columns)
  if (found === undefined) {
    const having = (which: Thunk): readonly string[] =>
      Object.keys(columns).filter((key) => columns[key]!._def[which] !== undefined)
    found = { defaultFn: having("defaultFn"), onUpdateFn: having("onUpdateFn") }
    thunksOf.set(columns, found)
  }
  return found[kind]
}

/** Whether a statement on `target` calls application functions each time it is built. */
export function hasThunks(target: WriteTarget | undefined, kind: Thunk): boolean {
  return thunkColumns(target, kind).length > 0
}

function thunkNode(target: WriteTarget, column: string, kind: Thunk): ExpressionNode {
  const def = columnOf(target, column)!._def
  const thunk = def[kind]!
  const label = `${target.table}.${column}`
  const read = (): unknown => {
    const value = thunk()
    if (value === undefined) {
      throw new InvalidParameterError({
        position: 0,
        message: `${kind === "defaultFn" ? "$defaultFn" : "$onUpdate"} of "${label}" returned undefined`,
      })
    }
    return value
  }
  return Object.freeze(
    rawParam(0, lateDefaultsActive() ? new LateValue(read) : read(), def.codec, label),
  )
}

/** The `$defaultFn` columns an insert row lacks, each with the value its function gives. */
export function defaultEntries(
  target: WriteTarget | undefined,
  present: readonly string[],
  thunks: readonly string[] = thunkColumns(target, "defaultFn"),
): (readonly [string, ExpressionNode])[] {
  return thunks
    .filter((column) => !present.includes(column))
    .map((column) => [column, thunkNode(target!, column, "defaultFn")] as const)
}

/** The `$onUpdate` assignments a SET list lacks. */
export function onUpdateAssignments(
  target: WriteTarget | undefined,
  present: readonly string[],
): { column: string; value: ExpressionNode }[] {
  return thunkColumns(target, "onUpdateFn")
    .filter((column) => !present.includes(column))
    .map((column) => ({ column, value: thunkNode(target!, column, "onUpdateFn") }))
}

export const DEFAULT_NODE: ExpressionNode = Object.freeze({
  type: "raw",
  sql: "DEFAULT",
  params: [],
})

export function predicateOf(
  arg: unknown,
  method: string,
  tables: () => unknown,
  unwrap: (value: unknown, method: string) => ExpressionNode,
): ExpressionNode {
  const result = typeof arg === "function" ? (arg as (t: unknown) => unknown)(tables()) : arg
  return unwrap(result, `${method}${typeof arg === "function" ? "(callback)" : "()"}`)
}

export function assignments(
  input: unknown,
  tables: () => unknown,
  method: string,
  target?: WriteTarget,
): { column: string; value: ExpressionNode }[] {
  const resolved =
    typeof input === "function" ? (input as (t: unknown) => unknown)(tables()) : input
  if (typeof resolved !== "object" || resolved === null || Array.isArray(resolved)) {
    throw new InvalidArgumentError(
      `${method}() takes an object of column values (or a callback that returns one); got ${resolved === undefined ? "undefined: is a return missing?" : typeof resolved}.`,
    )
  }
  const out: { column: string; value: ExpressionNode }[] = []
  for (const [column, value] of Object.entries(resolved)) {
    if (value === undefined) continue
    checkWritable(target, column)
    out.push({ column, value: valueNode(value, target, column) })
  }
  if (out.length === 0) {
    throw new EmptyQueryError(
      `${method}() needs at least one column: an empty object would produce invalid SQL.`,
    )
  }
  return out
}

export function mergeAssignments(
  current: readonly { column: string; value: ExpressionNode }[],
  added: readonly { column: string; value: ExpressionNode }[],
): { column: string; value: ExpressionNode }[] {
  const out = current.filter((c) => !added.some((a) => a.column === c.column))
  return [...out, ...added]
}

/** The four forms `select()` takes, resolved to column nodes. Shared by every `returning()`. */
export function fieldNodes(
  args: unknown[],
  method: string,
  sources: () => readonly ScopeSource[],
): ExpressionNode[] {
  if (args.length === 0)
    throw new EmptyQueryError(`.${method}() requires at least one column or expression.`)
  const first = args[0]
  const out: ExpressionNode[] = []
  if (typeof first === "string") {
    assertColumnNames(args, sources())
    for (const name of args) out.push(nameNode(name as string))
    return out
  }
  if (first instanceof Aliased) {
    for (const item of args as Aliased<unknown, string>[])
      out.push(withAlias(item.node, item.alias))
    return out
  }
  const fields =
    typeof first === "function"
      ? (first as (t: unknown) => unknown)(tableProxies(sources()))
      : first
  if (typeof fields !== "object" || fields === null) {
    throw new InvalidArgumentError(
      `.${method}() callback must return an object of aliased expressions.`,
    )
  }
  const entries = Object.entries(fields)
  if (entries.length === 0) {
    throw new EmptyQueryError(
      `.${method}({}) requires at least one aliased expression: an empty object is invalid.`,
    )
  }
  for (const [alias, value] of entries) {
    if (!isExpressionValue(value))
      throw new InvalidArgumentError(`.${method}(): "${alias}" is not an expression.`)
    out.push(withAlias(value.node, alias))
  }
  return out
}

export function starNode(table?: string): ExpressionNode {
  return Object.freeze({ type: "star", table })
}

/** Strips the qualifier `alias` from the columns of one statement; SELECTs inside it keep theirs. */
class StripAlias extends ASTWalker {
  #alias: string
  #stars: boolean

  constructor(alias: string, stars: boolean) {
    super()
    this.#alias = alias
    this.#stars = stars
  }

  override visitSelect(node: SelectNode): SelectNode {
    return node
  }

  override visitExpression(expr: ExpressionNode): ExpressionNode {
    if (expr.type === "column_ref" && expr.table === this.#alias) {
      return Object.freeze({ ...expr, table: undefined })
    }
    if (this.#stars && expr.type === "star" && expr.table === this.#alias) {
      return Object.freeze({ type: "star" as const, table: undefined })
    }
    // The text around an embedded column can open a SELECT, where the bare name is another table's.
    if (expr.type === "raw") return expr
    return super.visitExpression(expr)
  }
}

export function stripAlias(node: ExpressionNode, alias: string): ExpressionNode {
  return new StripAlias(alias, false).visitExpression(node)
}

export function unqualifyStatement<N extends InsertNode | UpdateNode | DeleteNode | MergeNode>(
  node: N,
  alias: string,
): N {
  return new StripAlias(alias, true).visitNode(node) as N
}

export function joinOf(
  type: "INNER" | "LEFT",
  args: unknown[],
  aliases: readonly string[],
  tablesFor: (extra: ScopeRef) => () => unknown,
  unwrap: (value: unknown, method: string) => ExpressionNode,
): { join: JoinNode; alias: string } {
  const [table, second, third] = args
  const given = typeof second === "string" ? second : undefined
  const on = given === undefined ? second : third
  const ref = parseTableRef(table as string, given)
  const alias = ref.alias ?? ref.name
  if (aliases.includes(alias)) {
    throw new ConflictingClausesError(
      `"${alias}" is already in this statement. Join the same table twice under another name: .${type.toLowerCase()}Join("table", "other", ...).`,
    )
  }
  const onNode = predicateOf(on, `.${type.toLowerCase()}Join`, tablesFor(ref), unwrap)
  return {
    join: Object.freeze({ type: "join", joinType: type, table: Object.freeze(ref), on: onNode }),
    alias,
  }
}

/** What the run methods of a write builder need from its context. */
export class Runner<O> {
  readonly #ctx: QueryContext
  readonly #draft: () => Draft
  readonly #rowSchema: StandardSchemaV1 | undefined

  constructor(ctx: QueryContext, draft: () => Draft, rowSchema?: StandardSchemaV1) {
    this.#ctx = ctx
    this.#draft = draft
    this.#rowSchema = rowSchema
  }

  toSQL(options?: { pretty?: boolean }): CompiledQuery {
    return options?.pretty === true
      ? this.#ctx.compile(this.#draft().node, undefined, { pretty: true })
      : compileDraft(this.#ctx, this.#draft())
  }

  toDebugSQL(): string {
    return this.#ctx.compile(this.#draft().node, undefined, { inline: true }).sql
  }

  #executor(): SumakExecutor {
    const exec = this.#ctx.executor
    if (!exec) {
      throw new MissingDriverError()
    }
    return exec
  }

  #rowsDraft(): Draft {
    const draft = this.#draft()
    const { returning } = draft.raw as { returning?: readonly unknown[] }
    if (returning !== undefined && returning.length === 0) {
      throw new NoReturningError(draft.raw.type)
    }
    return draft
  }

  async exec(options?: RunOptions): Promise<ExecuteResult> {
    const exec = this.#executor()
    return await runExecute(exec.driver(), this.toSQL(), options, exec.runContext?.())
  }

  async many(options?: RunOptions): Promise<O[]> {
    const exec = this.#executor()
    const statement = this.#rowsDraft()
    const driver = exec.driver()
    const { query, transform } = rowQuery(this.#ctx, exec, statement)
    const rows = await runQuery(driver, query, transform, options, exec.runContext?.())
    return (await validatedRows(this.#rowSchema, rows)) as unknown as O[]
  }

  async one(options?: OneOptions): Promise<O> {
    const exec = this.#executor()
    const statement = this.#rowsDraft()
    const driver = exec.driver()
    const { query, transform } = rowQuery(this.#ctx, exec, statement)
    const row = await runOne(driver, query, transform, options, exec.runContext?.())
    return (await validatedRow(this.#rowSchema, row, 0)) as unknown as O
  }

  async first(options?: RunOptions): Promise<O | null> {
    const exec = this.#executor()
    const statement = this.#rowsDraft()
    const driver = exec.driver()
    const { query, transform } = rowQuery(this.#ctx, exec, statement)
    const row = await runFirst(driver, query, transform, options, exec.runContext?.())
    return (row && (await validatedRow(this.#rowSchema, row, 0))) as unknown as O | null
  }

  stream(options?: StreamOptions): AsyncIterable<O> {
    const exec = this.#executor()
    exec.assertStreamable?.()
    return this.#rows(exec, options)
  }

  async *#rows(exec: SumakExecutor, options?: StreamOptions): AsyncIterable<O> {
    const statement = this.#rowsDraft()
    const driver = exec.driver()
    const { query, transform } = rowQuery(this.#ctx, exec, statement)
    let index = 0
    for await (const row of runStream(driver, query, transform, options, exec.runContext?.())) {
      yield (await validatedRow(this.#rowSchema, row, index++)) as unknown as O
    }
  }

  explain(options?: {
    analyze?: boolean
    format?: "TEXT" | "JSON" | "YAML" | "XML"
  }): ExplainBuilder {
    const node: ExplainNode = {
      type: "explain",
      statement: deepFreeze(this.#draft().node) as ExplainNode["statement"],
      analyze: options?.analyze,
      format: options?.format,
    }
    return new ExplainBuilder(
      node,
      this.#ctx.dialect.createPrinter(),
      this.#ctx.compile,
      this.#ctx.executor,
    )
  }

  toCompiled<P extends Record<string, unknown> = Record<string, unknown>>(): CompiledQueryFn<P, O> {
    return compiledFor<P, O>(
      deepFreeze(withLateDefaults(() => this.#draft().node)),
      "the write root",
      this.#ctx.dialect.createPrinter(),
      this.#ctx.compile,
      this.#ctx.executor,
      this.#rowSchema,
    )
  }
}

export type Ordering = OrderTerm<unknown> | ExpressionLike<unknown>

export function orderingsOf(
  result: unknown,
  direction: "ASC" | "DESC",
  nulls?: "FIRST" | "LAST",
): OrderByNode[] {
  const list: unknown[] = Array.isArray(result) ? result : [result]
  return list.map((item): OrderByNode => {
    if (item instanceof OrderTerm) return orderNode(item)
    if (!isExpressionValue(item)) {
      throw new InvalidArgumentError(
        `orderBy() callback must return an expression, asc()/desc() or an array of them; got ${item === undefined ? "undefined: is a return missing?" : typeof item}.`,
      )
    }
    return Object.freeze({ expr: item.node, direction, nulls })
  })
}
