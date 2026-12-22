import type { GraphTableNode } from "../ast/graph-nodes.ts"
import { shareGroupValues } from "../ast/group-values.ts"
import { checkQueryOptions, checkTableHints, checkTableSample } from "../ast/hints.ts"
import type { QueryOptions, TableHints } from "../ast/hints.ts"
import type {
  CTENode,
  ExplainNode,
  ExpressionNode,
  JoinNode,
  LockClause,
  NamedWindow,
  OrderByNode,
  SelectNode,
  SetOperation,
  SoftDeleteMode,
  SubqueryNode,
  TableFunctionNode,
  TableRefNode,
  TemporalClause,
  ValuesClauseNode,
} from "../ast/nodes.ts"
import { QueryFlags } from "../ast/nodes.ts"
import { outputName, withoutAlias } from "../ast/output-name.ts"
import { unwrapPredicate } from "../ast/typed-expression.ts"
import type { CompiledQueryFn, PlaceholderMarker } from "../builder/compiled.ts"
import { ExplainBuilder } from "../builder/explain.ts"
import { compiledFor } from "../builder/runners.ts"
import type { Supports } from "../dialect/features.ts"
import { assertStreams } from "../driver/capabilities.ts"
import type {
  OneOptions,
  RowTransformer,
  RunOptions,
  StreamOptions,
  SumakExecutor,
} from "../driver/execute.ts"
import {
  resultTransformer,
  runFirst,
  runOne,
  runQuery,
  runStream,
  MissingDriverError,
} from "../driver/execute.ts"
import { assertStandardSchema, validatedRow, validatedRows } from "../driver/row-validation.ts"
import { assertLabel } from "../driver/statement.ts"
import type { Row } from "../driver/types.ts"
import {
  EmptyQueryError,
  UnknownColumnError,
  ConflictingClausesError,
  InvalidQueryError,
  InvalidArgumentError,
} from "../errors.ts"
import { deriveResultContext } from "../plugin/result-context.ts"
import { schemaTableKeys, tableKey } from "../plugin/table-key.ts"
import type { Problem } from "../problem.ts"
import { countCodec } from "../schema/codec.ts"
import { relationsOf } from "../schema/relations.ts"
import type { StandardSchemaOutput, StandardSchemaV1 } from "../schema/standard-schema.ts"
import { joinTableKey } from "../schema/table-key.ts"
import type { SelectRow } from "../schema/types.ts"
import type { CompiledQuery, JoinType, SetOperator, SQLDialect } from "../types.ts"
import { checkFrame } from "../utils/integer.ts"
import { tableRefOf } from "../utils/table-ref.ts"
import { BATCH, batchEntry } from "./batch-item.ts"
import type { BatchEntry } from "./batch-item.ts"
import type { QueryContext } from "./context.ts"
import { countOf, countRows, runCount } from "./count-query.ts"
import { withCte, withSearchAndCycle } from "./cte.ts"
import type { RecursiveOptions, RecursiveRow, WithOptions } from "./cte.ts"
import { DerivedTable } from "./derived-table.ts"
import { Draft, compileDraft, rowQuery } from "./draft.ts"
import type { ExpressionLike, RowSource, WindowSpec } from "./expression.ts"
import {
  Aliased,
  OrderTerm,
  and,
  assertOrderColumn,
  Expression,
  expressionNode,
  isExpressionValue,
  or,
  orderNode,
  withAlias,
} from "./expression.ts"
import { deepFreeze } from "./freeze.ts"
import type { Gate, Needs } from "./gate.ts"
import type { ScopeRef, ScopeSource, VisibleCte } from "./known-columns.ts"
import { assertColumnNames, scopeSources, tableColumns } from "./known-columns.ts"
import {
  beyond,
  cursorOf,
  hiddenColumns,
  pageKeys,
  positionOf,
  positiveInteger,
  TOTAL,
  totalQuery,
  withoutHidden,
} from "./page.ts"
import type { CursorPage, CursorPageOptions, OffsetPage, OffsetPageOptions } from "./page.ts"
import { rowCountNode } from "./row-count.ts"
import type { Narrowed, Narrowing, NotNullRow } from "./row-types.ts"
import type {
  AllColumns,
  AmbiguousName,
  IsUnion,
  Merge,
  NullRow,
  NullScope,
  StoredScope,
  Tables,
  TypeOfColumn,
  ColumnName,
  Unambiguous,
} from "./scope.ts"
import { computedNames, computedNode, SharedScope, tableProxies } from "./scope.ts"
import { unqualify } from "./unqualify.ts"
import type { Equalities } from "./where-eq.ts"
import { equalities } from "./where-eq.ts"
import { relationFields } from "./with-relations.ts"
import type { FromTable, RelationFields, RelationInput, RelationProblem } from "./with-relations.ts"

export { DerivedTable } from "./derived-table.ts"

type NoColumns = Record<never, never>

/** What `selectFrom()` takes for its table. */
export interface FromOptions {
  /** Index and lock hints, per database. A dialect prints its own and ignores the others. */
  readonly hints?: TableHints
}

/** A sample of a table's rows: `percent` is 0 to 100, `seed` repeats the same sample. */
export interface TableSampleOptions<Dia extends SQLDialect = SQLDialect> {
  /** `"bernoulli"` picks rows (PostgreSQL), `"system"` picks pages. */
  readonly method: [Dia] extends ["mssql"] ? "system" : "bernoulli" | "system"
  readonly percent: number
  readonly seed?: number
}

/**
 * Goes on the table argument, next to its type parameter. Anywhere else the gate makes
 * `QueryRoot<"sqlite">` not assignable to `QueryRoot<SQLDialect>`.
 */
type Sampled<Dia extends SQLDialect> = Needs<Dia, "TABLESAMPLE", "TABLESAMPLE">

/** The alias a table is known by in a query: `audit.logs` is `logs`. */
export type TableAlias<T extends string> = T extends `${string}.${infer N}` ? N : T

type Fresh<S, T extends string> =
  TableAlias<T> extends keyof S
    ? Problem<`"${TableAlias<T>}" is already in this query: pass an alias`>
    : unknown

type Joined<S, A extends string, R> = Merge<S, { [K in A]: R }>

type Predicate<S> =
  | ((tables: Tables<S>) => ExpressionLike<boolean | null>)
  | ExpressionLike<boolean | null>

type Ordering = OrderTerm<unknown> | ExpressionLike<unknown>

type FieldTypes<R> = {
  [K in keyof R]: R[K] extends { readonly __type: infer T } ? T : never
}

/** `val(1)` is an `Expression<1>`; in a row made of values alone it reads as `number`. */
type Widened<T> = unknown extends T
  ? T
  : [T] extends [boolean]
    ? boolean
    : IsUnion<T> extends true
      ? T
      : T extends string | number
        ? {} extends Record<T, 1>
          ? T
          : T extends string
            ? string
            : number
        : T

type WidenedFields<R> = {
  [K in keyof R]: R[K] extends { readonly __type: infer T } ? Widened<T> : never
}

type AliasedFields<A extends readonly Aliased<unknown, string>[]> = {
  [I in A[number] as I["alias"]]: I["__type"]
}

type SetOpMatch<O, R> = [O] extends [R]
  ? [R] extends [O]
    ? unknown
    : Problem<"set operation: the two queries select different columns">
  : Problem<"set operation: the two queries select different columns">

type NoDuplicateColumns<S, Self> = [keyof S] extends [never]
  ? Problem<"selectAll() needs a table: this query has no FROM">
  : [AmbiguousName<StoredScope<S>>] extends [never]
    ? Self
    : Problem<`selectAll() would return the column "${AmbiguousName<StoredScope<S>> & string}" more than once: use selectAll("<table>") or name the columns`>

type BeforeJoins<S> =
  IsUnion<keyof S> extends true
    ? Problem<"selectAllExcept() lists the FROM table: call it before the joins">
    : unknown

export type RowOf<Q extends RowSource<unknown>> = Q["__row"]

type KeyValue<K> = K extends OrderTerm<infer V> ? V : K extends ExpressionLike<infer V> ? V : never

/** The row values a cursor page starts after: one per ordering key, never null. */
export type CursorValue<K> = K extends readonly unknown[]
  ? { [I in keyof K]: NonNullable<KeyValue<K[I]>> }
  : NonNullable<KeyValue<K>>

/** Columns `$if` may add: they are optional, because the condition may be false. */
type IfRow<O, O2> = Flatten<O & { [K in Exclude<keyof O2, keyof O>]?: O2[K] }>

type Flatten<T> = { [K in keyof T]: T[K] }

type StepMatch<R, R2> = [R2] extends [R]
  ? [R] extends [R2]
    ? unknown
    : Problem<"recursive step: it must select the same columns as the seed">
  : Problem<"recursive step: it must select the same columns as the seed">

/** A FROM-only source: GRAPH_TABLE(...) cannot be joined. */
export class GraphSource<A extends string, R> {
  declare readonly __row: R
  readonly alias: A
  readonly node: GraphTableNode

  constructor(alias: A, node: GraphTableNode) {
    this.alias = alias
    this.node = Object.freeze({ ...node, alias })
  }
}

interface Chain<T> {
  readonly head: T
  readonly tail: Chain<T> | undefined
}

function push<T>(chain: Chain<T> | undefined, head: T): Chain<T> {
  return { head, tail: chain }
}

function toArray<T>(chain: Chain<T> | undefined): T[] {
  const out: T[] = []
  if (chain === undefined) return out
  for (let c: Chain<T> | undefined = chain; c !== undefined; c = c.tail) out.push(c.head)
  return out.reverse()
}

interface State {
  readonly rowSchema?: StandardSchemaV1 | undefined
  readonly from:
    | TableRefNode
    | SubqueryNode
    | ValuesClauseNode
    | TableFunctionNode
    | GraphTableNode
    | undefined
  readonly aliases: Chain<string> | undefined
  readonly sourceCount: number
  readonly distinct: boolean
  readonly distinctOn: readonly ExpressionNode[] | undefined
  readonly columns: Chain<ExpressionNode> | undefined
  readonly joins: Chain<JoinNode> | undefined
  readonly where: ExpressionNode | undefined
  readonly groupBy: Chain<ExpressionNode> | undefined
  readonly having: ExpressionNode | undefined
  readonly orderBy: Chain<OrderByNode> | undefined
  readonly limit: ExpressionNode | undefined
  readonly withTies: boolean
  readonly offset: ExpressionNode | undefined
  readonly ctes: Chain<CTENode> | undefined
  /** The CTEs of the statement this query is a part of: a recursive step reads them by name. */
  readonly outerCtes: readonly VisibleCte[]
  /** The tables the relations of `.with({ ... })` read, which no CTE may take the name of. */
  readonly relationTables?: readonly string[]
  readonly setOps: Chain<{ op: SetOperator; query: SelectNode }> | undefined
  readonly lock: LockClause | undefined
  readonly windows: Chain<NamedWindow> | undefined
  readonly flags: number
  readonly softDeleteMode: SoftDeleteMode | undefined
  readonly crossTenantReason: string | undefined
  readonly label: string | undefined
  readonly options: QueryOptions | undefined
  /** A `before` page runs in reverse order; its rows are turned back to the order of an `after` page. */
  readonly reversed: boolean
  readonly keyset?: Keyset | undefined
}

/** What `.cursor()` set, so `.page()` can tell whether the query still has it. */
interface Keyset {
  readonly terms: readonly OrderTerm<unknown>[]
  readonly given: boolean
  readonly orderBy: State["orderBy"]
  readonly limit: ExpressionNode
  readonly pageSize: number
}

function attachSetOp(query: SelectNode, next: { op: SetOperator; query: SelectNode }): SelectNode {
  const setOp: SetOperation = query.setOp
    ? { op: next.op, query: next.query, left: query.setOp }
    : { op: next.op, query: next.query }
  return { ...query, setOp }
}

const TRUE: ExpressionNode = Object.freeze({ type: "literal", value: true })

function flipped(orderBy: Chain<OrderByNode> | undefined): Chain<OrderByNode> | undefined {
  let out: Chain<OrderByNode> | undefined
  for (const term of toArray(orderBy)) {
    out = push(out, { expr: term.expr, direction: term.direction === "ASC" ? "DESC" : "ASC" })
  }
  return out
}

function hiddenByCte(name: string): InvalidQueryError {
  return new InvalidQueryError(
    `a CTE named "${name}" hides the table a relation of .with({ ... }) reads: rename the CTE`,
  )
}

function nameNode(name: string): ExpressionNode {
  return { type: "column_ref", column: name, table: undefined }
}

function predicateNode(arg: unknown, method: string, tables: () => unknown): ExpressionNode {
  const result = typeof arg === "function" ? (arg as (t: unknown) => unknown)(tables()) : arg
  return unwrapPredicate(result, `${method}${typeof arg === "function" ? "(callback)" : "()"}`)
}

function expressionsOf(result: unknown, method: string): ExpressionNode[] {
  const list = Array.isArray(result) ? result : [result]
  return list.map((item) => {
    if (!isExpressionValue(item)) {
      throw new InvalidArgumentError(
        `${method}() callback must return an expression (or an array of them); got ${item === undefined ? "undefined: is a return missing?" : typeof item}.`,
      )
    }
    return item.node
  })
}

function orderingsOf(result: unknown, direction: "ASC" | "DESC", nulls?: "FIRST" | "LAST") {
  const list: unknown[] = Array.isArray(result) ? result : [result]
  return list.map((item): OrderByNode => {
    if (item instanceof OrderTerm) return orderNode(item)
    if (!isExpressionValue(item)) {
      throw new InvalidArgumentError(
        `orderBy() callback must return an expression, ${"asc()/desc()"} or an array of them; got ${item === undefined ? "undefined: is a return missing?" : typeof item}.`,
      )
    }
    return Object.freeze({ expr: item.node, direction, nulls })
  })
}

interface CteWith<S, O, D, Dia extends SQLDialect, F> {
  <N extends string, R>(
    name: N,
    query: RowSource<R>,
    options?: WithOptions<R>,
  ): SelectBuilder<S, O, D & { [K in N]: R }, Dia, F>
}

interface RelationWith<S, O, D, Dia extends SQLDialect, F, Source, T> {
  <const W extends RelationInput<Source, T>>(
    this: [RelationProblem<Source, T, O, W>] extends [never]
      ? unknown
      : Problem<RelationProblem<Source, T, O, W> & string>,
    relations: W,
  ): SelectBuilder<S, Merge<O, RelationFields<Source, T, W>>, D, Dia, F>
}

/**
 * The relation form exists only where FROM is a table of a `sumak()` instance. On the builders of
 * a schema's views it would make TypeScript compare two schemas without end.
 */
type WithMethod<S, O, D, Dia extends SQLDialect, F> = [F] extends [never]
  ? CteWith<S, O, D, Dia, F>
  : [F] extends [FromTable<infer Source, infer T>]
    ? CteWith<S, O, D, Dia, F> & RelationWith<S, O, D, Dia, F, Source, T>
    : CteWith<S, O, D, Dia, F>

type FromOf<Source, T> = [Source] extends [never] ? never : FromTable<Source, T>

export class SelectBuilder<
  S,
  O,
  D,
  Dia extends SQLDialect = SQLDialect,
  F = any,
> implements RowSource<O> {
  declare readonly __row: O
  readonly #ctx: QueryContext
  readonly #state: State
  #built: Draft<SelectNode> | undefined
  #scope: SharedScope | undefined
  /** What `.first()` and `.one()` send; the plan of their rows is cached by this node. */
  #limited: { 1?: Draft; 2?: Draft } | undefined

  /** @internal use `QueryRoot.selectFrom()` */
  constructor(ctx: QueryContext, state: State) {
    this.#ctx = ctx
    this.#state = state
  }

  #next<S2 = S, O2 = O, D2 = D>(patch: Partial<State>): SelectBuilder<S2, O2, D2, Dia, F> {
    return this.#into({ ...this.#state, ...patch })
  }

  #into<S2 = S, O2 = O, D2 = D>(state: State): SelectBuilder<S2, O2, D2, Dia, F> {
    const st = this.#state
    const next = new SelectBuilder<S2, O2, D2, Dia, F>(this.#ctx, state)
    if (
      state.from === st.from &&
      state.joins === st.joins &&
      state.ctes === st.ctes &&
      state.outerCtes === st.outerCtes
    ) {
      next.#scope = this.#shared()
    }
    return next
  }

  #shared(): SharedScope {
    return (this.#scope ??= new SharedScope(() => this.#read()))
  }

  #ctes(): VisibleCte[] {
    return [...this.#state.outerCtes, ...toArray(this.#state.ctes)]
  }

  #sources(): readonly ScopeSource[] {
    return this.#shared().sources
  }

  #read(extra?: ScopeRef): ScopeSource[] {
    const { from, joins } = this.#state
    const refs = [from, ...toArray(joins).map((j) => j.table), extra]
    return scopeSources(refs, this.#ctx.schema, this.#ctes())
  }

  #tables(extra?: ScopeRef): () => unknown {
    return () => (extra === undefined ? this.#shared().tables : tableProxies(this.#read(extra)))
  }

  /** GROUP BY of SQL Server knows no output alias, so one stands there as its expression. */
  #grouped(names: ExpressionNode[]): ExpressionNode[] {
    if (this.#ctx.dialect.name !== "mssql") return names
    const sources = this.#sources()
    const outputs = toArray(this.#state.columns)
    return names.map((node) => {
      if (node.type !== "column_ref" || node.table !== undefined) return node
      if (sources.some((s) => s.columns === undefined || s.columns.has(node.column))) return node
      const output = outputs.find((column) => outputName(column) === node.column)
      return output === undefined ? node : Object.freeze(withoutAlias(output))
    })
  }

  /** The nodes of names a clause takes, which may also be the aliases of the select list. */
  #named(names: unknown[]): ExpressionNode[] {
    const sources = this.#sources()
    const outputs = new Set(toArray(this.#state.columns).flatMap((c) => outputName(c) ?? []))
    assertColumnNames(names, sources, () => new Set([...outputs, ...computedNames(sources)]))
    return (names as string[]).map(
      (name) =>
        (outputs.has(name) ? undefined : computedNode(name, sources)) ??
        Object.freeze(nameNode(name)),
    )
  }

  /**
   * Chooses the columns: names, an object of aliased expressions, or a callback that gets
   * the scope. Each call adds columns; the row type holds only what was selected.
   *
   * @example
   * ```ts
   * db.selectFrom("users").select("id", "name").toSQL()
   * // SELECT "id", "name" FROM "users"
   *
   * db.selectFrom("users").select(({ users }) => ({ nextAge: users.age.add(1) })).toSQL()
   * // SELECT ("age" + $1) AS "nextAge" FROM "users"
   * // params: [1]
   * ```
   */
  select<R extends Record<string, ExpressionLike<unknown>>>(
    fields: (tables: Tables<S>) => R,
  ): SelectBuilder<S, Merge<O, FieldTypes<R>>, D, Dia, F>
  select<R extends Record<string, ExpressionLike<unknown>>>(
    fields: R,
  ): SelectBuilder<S, Merge<O, FieldTypes<R>>, D, Dia, F>
  select<A extends Aliased<unknown, string>[]>(
    ...items: A
  ): SelectBuilder<S, Merge<O, AliasedFields<A>>, D, Dia, F>
  select<K extends ColumnName<S>>(
    ...names: (K & Unambiguous<S, NoColumns, K>)[]
  ): SelectBuilder<S, Merge<O, { [P in K]: TypeOfColumn<S, P> }>, D, Dia, F>
  select(...args: unknown[]): unknown {
    if (args.length === 0)
      throw new EmptyQueryError(".select() requires at least one column or expression.")
    const first = args[0]
    const added: ExpressionNode[] = []
    if (typeof first === "function") {
      const fields = first(this.#tables()())
      this.#addFields(fields, added)
    } else if (typeof first === "string") {
      const sources = this.#sources()
      assertColumnNames(args, sources, () => computedNames(sources))
      for (const name of args as string[]) {
        const field = computedNode(name, sources)
        added.push(field === undefined ? Object.freeze(nameNode(name)) : withAlias(field, name))
      }
    } else if (first instanceof Aliased) {
      for (const item of args as Aliased<unknown, string>[]) {
        added.push(withAlias(item.node, item.alias))
      }
    } else {
      this.#addFields(first, added)
    }
    let columns = this.#state.columns
    for (const node of added) columns = push(columns, node)
    return this.#into({ ...this.#state, columns })
  }

  #addFields(fields: unknown, into: ExpressionNode[]): void {
    if (typeof fields !== "object" || fields === null) {
      throw new InvalidArgumentError(
        ".select() callback must return an object of aliased expressions.",
      )
    }
    const entries = Object.entries(fields)
    if (entries.length === 0) {
      throw new EmptyQueryError(
        ".select({}) requires at least one aliased expression: an empty object is invalid.",
      )
    }
    for (const [alias, value] of entries) {
      if (!isExpressionValue(value)) {
        throw new InvalidArgumentError(`.select(): "${alias}" is not an expression.`)
      }
      into.push(withAlias(value.node, alias))
    }
  }

  /**
   * Selects every column of the query, or of one table in it when a table name is given. The fields
   * of `withComputed()` are not columns: name them in `select()`.
   *
   * @example
   * ```ts
   * db.selectFrom("users").selectAll().toSQL()
   * // SELECT * FROM "users"
   * ```
   */
  selectAll(
    this: NoDuplicateColumns<S, SelectBuilder<S, O, D, Dia, F>>,
  ): SelectBuilder<S, Merge<O, AllColumns<S>>, D, Dia, F>
  selectAll<A extends keyof S & string>(
    table: A,
  ): SelectBuilder<S, Merge<O, AllColumns<Pick<S, A>>>, D, Dia, F>
  selectAll(this: unknown, table?: string): unknown {
    const self = this as SelectBuilder<S, O, D, Dia, F>
    if (self.#state.from === undefined) {
      throw new InvalidQueryError("selectAll() needs a table: this query has no FROM")
    }
    const node: ExpressionNode = Object.freeze({ type: "star", table })
    return self.#into({ ...self.#state, columns: push(self.#state.columns, node) })
  }

  /**
   * Selects every column of the FROM table except the named ones, as an explicit list in schema
   * order. The list is fixed by the schema, so a column the database gained is not selected. Call it
   * before a join.
   *
   * @example
   * ```ts
   * db.selectFrom("posts").selectAllExcept("published", "tenantId").toSQL()
   * // SELECT "id", "userId", "title" FROM "posts"
   * ```
   */
  selectAllExcept<K extends keyof AllColumns<S> & string>(
    this: BeforeJoins<S>,
    ...names: K[]
  ): SelectBuilder<S, Merge<O, Omit<AllColumns<S>, K>>, D, Dia, F>
  selectAllExcept(this: unknown, ...names: string[]): unknown {
    const self = this as SelectBuilder<S, O, D, Dia, F>
    const { from, ctes, aliases } = self.#state
    const { schema } = self.#ctx
    const known = schemaTableKeys(schema)
    const key =
      from?.type === "table_ref" && known !== undefined ? tableKey(from, known) : undefined
    const table =
      key === undefined || toArray(ctes).some((c) => c.name === key)
        ? undefined
        : schema?.normalized[key]
    if (key === undefined || table === undefined) {
      throw new InvalidQueryError(
        ".selectAllExcept() needs a table of the schema in FROM; name the columns with .select().",
      )
    }
    const all = Object.keys(table.columns)
    for (const name of names) {
      if (!all.includes(name)) {
        throw new UnknownColumnError({ table: key, column: name, known: all })
      }
    }
    const kept = all.filter((name) => !names.includes(name))
    if (kept.length === 0) {
      throw new EmptyQueryError(`.selectAllExcept() leaves no column of "${key}".`)
    }
    const alias = toArray(aliases)[0]!
    let columns = self.#state.columns
    for (const column of kept) {
      columns = push(columns, Object.freeze({ type: "column_ref", table: alias, column }))
    }
    return self.#next({ columns })
  }

  /**
   * Reads soft-deleted rows too. With the `softDelete` plugin a read adds `deletedAt IS
   * NULL` unless this is called.
   *
   * @example
   * ```ts
   * softDeleteDb.selectFrom("users").select("id").includeDeleted().toSQL()
   * // SELECT "id" FROM "users"
   * ```
   */
  includeDeleted(): SelectBuilder<S, O, D, Dia, F> {
    return this.#next({ softDeleteMode: "include" })
  }

  /**
   * Reads only the soft-deleted rows: the `softDelete` plugin adds `deletedAt IS NOT NULL`.
   *
   * @example
   * ```ts
   * softDeleteDb.selectFrom("users").select("id").onlyDeleted().toSQL()
   * // SELECT "id" FROM "users" WHERE ("deletedAt" IS NOT NULL)
   * ```
   */
  onlyDeleted(): SelectBuilder<S, O, D, Dia, F> {
    return this.#next({ softDeleteMode: "only" })
  }

  /**
   * Opts this query out of the `multiTenant({ strict: true })` check that stops a listed and
   * an unlisted table meeting in one SELECT. Listed tables stay filtered. Give the reason; query
   * events carry it as `crossTenantReason`.
   *
   * @example
   * ```ts
   * tenantDb
   *   .selectFrom("posts")
   *   .innerJoin("users", ({ users, posts }) => users.id.eq(posts.userId))
   *   .select("title", "name")
   *   .crossTenant({ reason: "users is shared reference data" })
   *   .toSQL()
   * // SELECT "title", "name" FROM "posts" INNER JOIN "users" ON ("users"."id" =
   * //   "posts"."userId") WHERE ("posts"."tenantId" = $1)
   * // params: [1]
   * ```
   */
  crossTenant(opts: { reason: string }): SelectBuilder<S, O, D, Dia, F> {
    return this.#next({
      flags: this.#state.flags | QueryFlags.CrossTenantOptOut,
      crossTenantReason: opts.reason,
    })
  }

  /**
   * Names the statement in query events, logs and spans. `toSQL()` does not change; with
   * `sumak({ sqlComments: true })` the text sent starts with `/* label=... *\/`. The run option
   * `label` wins over it. Only the outermost
   * statement's label counts. Use fixed names written in the code, never a value from a request.
   *
   * @example
   * ```ts
   * db.selectFrom("users").select("id").label("users.ids").toSQL()
   * // SELECT "id" FROM "users"
   * ```
   */
  label(name: string): SelectBuilder<S, O, D, Dia, F> {
    return this.#next({ label: assertLabel(name) })
  }

  /**
   * Removes duplicate rows: `SELECT DISTINCT`.
   *
   * @example
   * ```ts
   * db.selectFrom("users").select("name").distinct().toSQL()
   * // SELECT DISTINCT "name" FROM "users"
   * ```
   */
  distinct(): SelectBuilder<S, O, D, Dia, F> {
    return this.#next({ distinct: true })
  }

  /**
   * Keeps the first row of each group of the named columns (`DISTINCT ON`). Order by the
   * same columns first, then by what chooses the row. The other databases have no such
   * clause: they get the same rows from `ROW_NUMBER()` in a derived table, which needs that
   * `orderBy()` and named columns instead of `selectAll()`.
   *
   * @example
   * ```ts
   * db.selectFrom("posts")
   *   .select("userId", "title")
   *   .distinctOn("userId")
   *   .orderBy("userId")
   *   .toSQL()
   * // SELECT DISTINCT ON ("userId") "userId", "title" FROM "posts" ORDER BY "userId" ASC
   * // MySQL: SELECT `userId`, `title` FROM (SELECT `userId`, `title`, `userId` AS
   * //   `sumak_o0`, ROW_NUMBER() OVER (PARTITION BY `userId`) AS `sumak_rn` FROM
   * //   `posts`) AS `sumak_d` WHERE (`sumak_rn` = 1) ORDER BY `sumak_o0` ASC
   * ```
   */
  distinctOn<C extends ColumnName<S> | (keyof O & string)>(
    ...names: (C & Unambiguous<S, O, C>)[]
  ): SelectBuilder<S, O, D, Dia, F>
  distinctOn(
    by: (tables: Tables<S>) => ExpressionLike<unknown> | ExpressionLike<unknown>[],
  ): SelectBuilder<S, O, D, Dia, F>
  distinctOn(...args: unknown[]): unknown {
    const nodes =
      typeof args[0] === "function"
        ? expressionsOf((args[0] as (t: unknown) => unknown)(this.#tables()()), "distinctOn")
        : this.#named(args)
    return this.#next({ distinct: true, distinctOn: nodes })
  }

  /**
   * Adds a condition. The callback gets the scope; several calls are joined with AND.
   *
   * @example
   * ```ts
   * db.selectFrom("users").select("id").where(({ users }) => users.age.gte(18)).toSQL()
   * // SELECT "id" FROM "users" WHERE ("age" >= $1)
   * // params: [18]
   * ```
   */
  where(predicate: Predicate<S>): SelectBuilder<S, O, D, Dia, F> {
    const node = predicateNode(predicate, ".where", this.#tables())
    const current = this.#state.where
    const where: ExpressionNode = current
      ? Object.freeze({ type: "binary_op", op: "AND", left: current, right: node })
      : node
    return this.#into({ ...this.#state, where })
  }

  /**
   * Adds an equality for every key of the object; `null` means `IS NULL`. The keys are columns
   * of the `selectFrom()` table, so call it before a join. A key that is `undefined` throws.
   *
   * The keys choose the columns, so write them yourself: an object from a request would let the
   * caller choose what to filter by.
   *
   * @example
   * ```ts
   * db.selectFrom("users").select("id").whereEq({ active: true, age: null }).toSQL()
   * // SELECT "id" FROM "users" WHERE (("active" = $1) AND ("age" IS NULL))
   * // params: [true]
   * ```
   */
  whereEq(
    this: IsUnion<keyof S> extends true
      ? Problem<"whereEq() reads the selectFrom() table: call it before the joins, or use where()">
      : unknown,
    values: Equalities<S[keyof S]>,
  ): SelectBuilder<S, O, D, Dia, F>
  whereEq(this: unknown, values: unknown): unknown {
    const self = this as SelectBuilder<S, O, D, Dia, F>
    return self.where(equalities(values, self.#sources()[0]!))
  }

  /**
   * Adds a condition joined to the earlier `where()` with OR.
   *
   * @example
   * ```ts
   * db.selectFrom("users")
   *   .select("id")
   *   .where(({ users }) => users.active.eq(true))
   *   .orWhere(({ users }) => users.age.gt(65))
   *   .toSQL()
   * // SELECT "id" FROM "users" WHERE (("active" = $1) OR ("age" > $2))
   * // params: [true, 65]
   * ```
   */
  orWhere(predicate: Predicate<S>): SelectBuilder<S, O, D, Dia, F> {
    const node = predicateNode(predicate, ".orWhere", this.#tables())
    const current = this.#state.where
    return this.#next({
      where: current
        ? Object.freeze({ type: "binary_op", op: "OR", left: current, right: node })
        : node,
    })
  }

  /**
   * Filters groups after `groupBy()`. Several calls are joined with AND.
   *
   * @example
   * ```ts
   * db.selectFrom("posts")
   *   .select(({ posts }) => ({ userId: posts.userId, total: count() }))
   *   .groupBy("userId")
   *   .having(() => count().gt(1))
   *   .toSQL()
   * // SELECT "userId" AS "userId", COUNT(*) AS "total" FROM "posts" GROUP BY "userId"
   * //   HAVING (COUNT(*) > $1)
   * // params: [1]
   * ```
   */
  having(predicate: Predicate<S>): SelectBuilder<S, O, D, Dia, F> {
    const node = predicateNode(predicate, ".having", this.#tables())
    const current = this.#state.having
    return this.#next({
      having: current
        ? Object.freeze({ type: "binary_op", op: "AND", left: current, right: node })
        : node,
    })
  }

  /**
   * Groups rows by columns or by the expressions a callback returns.
   *
   * @example
   * ```ts
   * db.selectFrom("posts")
   *   .select(({ posts }) => ({ userId: posts.userId, total: count() }))
   *   .groupBy("userId")
   *   .toSQL()
   * // SELECT "userId" AS "userId", COUNT(*) AS "total" FROM "posts" GROUP BY "userId"
   * ```
   */
  groupBy<C extends ColumnName<S> | (keyof O & string)>(
    ...names: (C & Unambiguous<S, O, C>)[]
  ): SelectBuilder<S, O, D, Dia, F>
  groupBy(
    by: (tables: Tables<S>) => ExpressionLike<unknown> | ExpressionLike<unknown>[],
  ): SelectBuilder<S, O, D, Dia, F>
  groupBy(...args: unknown[]): unknown {
    const nodes =
      typeof args[0] === "function"
        ? expressionsOf((args[0] as (t: unknown) => unknown)(this.#tables()()), "groupBy")
        : this.#grouped(this.#named(args))
    let groupBy = this.#state.groupBy
    for (const node of nodes) groupBy = push(groupBy, node)
    return this.#next({ groupBy })
  }

  /**
   * Orders the rows by a column, or by the orderings a callback returns (`.asc()`,
   * `.desc()`). Direction and NULLS FIRST/LAST are the second and third argument of the
   * column form.
   *
   * @example
   * ```ts
   * db.selectFrom("users")
   *   .select("id", "name")
   *   .orderBy("name")
   *   .orderBy(({ users }) => users.age.desc())
   *   .toSQL()
   * // SELECT "id", "name" FROM "users" ORDER BY "name" ASC, "age" DESC
   * ```
   */
  orderBy<C extends ColumnName<S> | (keyof O & string)>(
    column: C & Unambiguous<S, O, C>,
    direction?: "ASC" | "DESC",
    nulls?: "FIRST" | "LAST",
  ): SelectBuilder<S, O, D, Dia, F>
  orderBy(
    by: (tables: Tables<S>) => Ordering | Ordering[],
    direction?: "ASC" | "DESC",
    nulls?: "FIRST" | "LAST",
  ): SelectBuilder<S, O, D, Dia, F>
  orderBy(by: unknown, direction: "ASC" | "DESC" = "ASC", nulls?: "FIRST" | "LAST"): unknown {
    if (typeof by === "string") assertOrderColumn(by)
    const terms =
      typeof by === "function"
        ? orderingsOf(by(this.#tables()()), direction, nulls)
        : this.#named([by]).map((n) => orderNode(new OrderTerm(n, direction, nulls)))
    let orderBy = this.#state.orderBy
    for (const term of terms) orderBy = push(orderBy, term)
    return this.#into({ ...this.#state, orderBy })
  }

  /**
   * Returns at most `n` rows. `n` is a non-negative integer, sent as a parameter, or a
   * `placeholder()` that a compiled query checks at every call. `withTies` also keeps the rows
   * that sort equal to the last one, so it needs `orderBy()`; MySQL and SQLite rank a derived
   * table for it, which takes no `offset()`, `distinct()` or set operation.
   *
   * @example
   * ```ts
   * db.selectFrom("users").select("id").limit(10).toSQL()
   * // SELECT "id" FROM "users" LIMIT $1
   * // params: [10]
   *
   * const page = db.selectFrom("users")
   *   .select("id")
   *   .limit(placeholder("pageSize"))
   *   .toCompiled<{ pageSize: number }>()
   * page({ pageSize: 20 })
   * // SELECT "id" FROM "users" LIMIT $1
   * // params: [20]
   *
   * db.selectFrom("users").select("id").orderBy("age", "DESC").limit(10, { withTies: true }).toSQL()
   * // SELECT "id" FROM "users" ORDER BY "age" DESC FETCH FIRST $1 ROWS WITH TIES
   * // params: [10]
   * ```
   */
  limit(
    n: number | PlaceholderMarker,
    options?: { withTies?: boolean },
  ): SelectBuilder<S, O, D, Dia, F> {
    return this.#into({
      ...this.#state,
      limit: rowCountNode(n, ".limit()"),
      withTies: options?.withTies === true,
    })
  }

  /**
   * Skips the first `n` rows. `n` is a non-negative integer, sent as a parameter, or a
   * `placeholder()`. SQL Server needs an `orderBy()`, also for `offset(0)`.
   *
   * @example
   * ```ts
   * db.selectFrom("users").select("id").orderBy("id").limit(10).offset(20).toSQL()
   * // SELECT "id" FROM "users" ORDER BY "id" ASC LIMIT $1 OFFSET $2
   * // params: [10, 20]
   * ```
   */
  offset(n: number | PlaceholderMarker): SelectBuilder<S, O, D, Dia, F> {
    return this.#into({ ...this.#state, offset: rowCountNode(n, ".offset()") })
  }

  /**
   * Reads a system-versioned (temporal) table as it was at a time. SQL Server only.
   *
   * @example
   * ```ts
   * mssqlDb.selectFrom("users").forSystemTime({ kind: "all" }).toSQL()
   * // SQL Server: SELECT * FROM [users] FOR SYSTEM_TIME ALL
   * ```
   */
  forSystemTime(clause: TemporalClause): SelectBuilder<S, O, D, Dia, F> {
    const from = this.#state.from
    if (from?.type !== "table_ref") {
      throw new InvalidQueryError("forSystemTime() applies to a table source")
    }
    return this.#next({ from: Object.freeze({ ...from, temporal: clause }) })
  }

  /**
   * Locks the selected rows: `FOR UPDATE`, `FOR SHARE`, `FOR NO KEY UPDATE` or `FOR KEY
   * SHARE`. `skipLocked` and `noWait` are exclusive. The lock lasts until the transaction
   * ends. SQL Server takes `update` and `share` as table hints and locks every row the plan
   * reads: index the columns you filter and order by.
   *
   * @example
   * ```ts
   * db.selectFrom("users")
   *   .select("id")
   *   .where(({ users }) => users.active.eq(true))
   *   .lock({ mode: "update", skipLocked: true })
   *   .toSQL()
   * // SELECT "id" FROM "users" WHERE ("active" = $1) FOR UPDATE SKIP LOCKED
   * // SQL Server: SELECT [id] FROM [users] WITH (UPDLOCK, ROWLOCK, READPAST) WHERE
   * //   ([active] = @p0)
   * // params: [true]
   * ```
   */
  lock(options: {
    mode: "update" | "share" | "no_key_update" | "key_share"
    skipLocked?: boolean
    noWait?: boolean
    of?: (keyof S & string)[]
  }): SelectBuilder<S, O, D, Dia, F> {
    if (options.skipLocked === true && options.noWait === true) {
      throw new ConflictingClausesError(
        ".lock() cannot set both skipLocked and noWait: SQL only allows one.",
      )
    }
    const modes = {
      update: "UPDATE",
      share: "SHARE",
      no_key_update: "NO KEY UPDATE",
      key_share: "KEY SHARE",
    } as const
    const lock: LockClause = {
      mode: modes[options.mode],
      ...(options.skipLocked ? { skipLocked: true } : {}),
      ...(options.noWait ? { noWait: true } : {}),
      ...(options.of && options.of.length > 0 ? { of: [...options.of] } : {}),
    }
    return this.#next({ lock })
  }

  /**
   * Adds a common table expression the query can read: its name joins the tables the
   * callbacks see.
   *
   * @example
   * ```ts
   * db.selectFrom("users")
   *   .with("authors", db.selectFrom("posts").select("userId"))
   *   .innerJoin("authors", ({ users, authors }) => authors.userId.eq(users.id))
   *   .select("name")
   *   .toSQL()
   * // WITH "authors" AS (SELECT "userId" FROM "posts") SELECT "name" FROM "users" INNER
   * //   JOIN "authors" ON ("authors"."userId" = "users"."id")
   * ```
   *
   * With an object it reads related rows instead, in the same statement: each key is a relation
   * of the table in FROM, declared under `relations` in `defineSchema()`. A `many()` relation adds
   * an array to the row, a `one()` relation an object or `null`. `true` reads every column.
   *
   * @example
   * ```ts
   * import { defineSchema, integer, serial, sumak, text } from "sumak"
   * import { pgDialect } from "sumak/pg"
   *
   * const db = sumak({
   *   dialect: pgDialect(),
   *   schema: defineSchema({
   *     tables: {
   *       users: { id: serial().primaryKey(), name: text().notNull() },
   *       posts: { id: serial().primaryKey(), userId: integer().notNull(), title: text().notNull() },
   *     },
   *     relations: ({ one, many }) => ({
   *       users: { posts: many("posts", { from: "id", to: "userId" }) },
   *       posts: { author: one("users", { from: "userId", to: "id" }) },
   *     }),
   *   }),
   * })
   *
   * db.selectFrom("users")
   *   .select("id")
   *   .with({
   *     posts: {
   *       select: ["id", "title"],
   *       where: ({ posts }) => posts.title.like("a%"),
   *       orderBy: ({ posts }) => posts.id.desc(),
   *       limit: 5,
   *       with: { author: true },
   *     },
   *   })
   * ```
   */
  get with(): WithMethod<S, O, D, Dia, F> {
    return this.#with as unknown as WithMethod<S, O, D, Dia, F>
  }

  #with(this: unknown, first: unknown, query?: unknown, options?: WithOptions<any>): unknown {
    const self = this as SelectBuilder<S, O, D, Dia, F>
    if (typeof first !== "string") return self.#withRelations(first)
    return self.#withCte(withCte(first, (query as RowSource<unknown>).build(), options))
  }

  #withCte<N extends string, R>(cte: CTENode): SelectBuilder<S, O, D & { [K in N]: R }, Dia, F> {
    if (this.#state.relationTables?.includes(cte.name)) throw hiddenByCte(cte.name)
    return this.#next<S, O, D & { [K in N]: R }>({ ctes: push(this.#state.ctes, cte) })
  }

  #withRelations(input: unknown): unknown {
    const { from, aliases, columns } = this.#state
    const { schema } = this.#ctx
    const cteNames = new Set(this.#ctes().map((c) => c.name))
    if (
      from?.type !== "table_ref" ||
      (from.schema === undefined && cteNames.has(from.name)) ||
      schema === undefined
    ) {
      throw new InvalidQueryError(
        ".with({ ... }) reads relations of a schema table: put it in FROM",
      )
    }
    const enclosing = toArray(aliases)
    const relationTables = [...(this.#state.relationTables ?? [])]
    const fields = relationFields(
      input,
      {
        table: joinTableKey(from.schema, from.name),
        alias: enclosing[0]!,
        enclosing,
        depth: 1,
      },
      {
        relations: relationsOf(schema),
        selectFrom: (table, alias) => {
          if (cteNames.has(table)) throw hiddenByCte(table)
          relationTables.push(table)
          return new QueryRoot<any, Dia>(this.#ctx).selectFrom(table, alias as string) as any
        },
        columnsOf: (table) => tableColumns(schema, table),
      },
    )
    const taken = new Set(toArray(columns).map(outputName))
    for (const name of Object.keys(fields)) {
      if (taken.has(name)) throw new InvalidQueryError(`.with(): "${name}" is already selected`)
    }
    return this.#next({ relationTables }).select(fields)
  }

  /**
   * Defines a named window that `.over("name")` refers to. `from` builds on another named
   * window.
   *
   * @example
   * ```ts
   * db.selectFrom("posts")
   *   .select(({ posts }) => ({ userId: posts.userId, running: count().over("w") }))
   *   .window("w", ({ posts }) => ({ partitionBy: [posts.userId], orderBy: [posts.id.asc()] }))
   *   .toSQL()
   * // SELECT "userId" AS "userId", COUNT(*) OVER "w" AS "running" FROM "posts" WINDOW
   * //   "w" AS (PARTITION BY "userId" ORDER BY "id" ASC)
   * ```
   */
  window(
    name: string,
    spec: WindowSpec | ((tables: Tables<S>) => WindowSpec),
    options?: { from?: string },
  ): SelectBuilder<S, O, D, Dia, F> {
    const resolved = typeof spec === "function" ? spec(this.#tables()() as Tables<S>) : spec
    checkFrame(resolved.frame)
    const entry: NamedWindow = {
      name,
      partitionBy: (resolved.partitionBy ?? []).map((e) => expressionNode(e, "partitionBy")),
      orderBy: (resolved.orderBy ?? []).map(orderNode),
      frame: resolved.frame,
      baseName: options?.from,
    }
    return this.#next({ windows: push(this.#state.windows, entry) })
  }

  /**
   * Appends `UNION` with another query that returns the same row shape.
   *
   * @example
   * ```ts
   * db.selectFrom("users").select("id").union(db.selectFrom("posts").select("id")).toSQL()
   * // SELECT "id" FROM "users" UNION SELECT "id" FROM "posts"
   * ```
   */
  union<R>(query: RowSource<R> & SetOpMatch<O, R>): SelectBuilder<S, O, D, Dia, F> {
    return this.#setOp("UNION", query)
  }

  /**
   * Appends `UNION ALL` with another query that returns the same row shape.
   *
   * @example
   * ```ts
   * db.selectFrom("users")
   *   .select("id")
   *   .unionAll(db.selectFrom("posts").select("id"))
   *   .toSQL()
   * // SELECT "id" FROM "users" UNION ALL SELECT "id" FROM "posts"
   * ```
   */
  unionAll<R>(query: RowSource<R> & SetOpMatch<O, R>): SelectBuilder<S, O, D, Dia, F> {
    return this.#setOp("UNION ALL", query)
  }

  /**
   * Appends `INTERSECT` with another query that returns the same row shape.
   *
   * @example
   * ```ts
   * db.selectFrom("users")
   *   .select("id")
   *   .intersect(db.selectFrom("posts").select("id"))
   *   .toSQL()
   * // SELECT "id" FROM "users" INTERSECT SELECT "id" FROM "posts"
   * ```
   */
  intersect<R>(query: RowSource<R> & SetOpMatch<O, R>): SelectBuilder<S, O, D, Dia, F> {
    return this.#setOp("INTERSECT", query)
  }

  /**
   * Appends `INTERSECT ALL` with another query that returns the same row shape.
   *
   * @example
   * ```ts
   * db.selectFrom("users")
   *   .select("id")
   *   .intersectAll(db.selectFrom("posts").select("id"))
   *   .toSQL()
   * // SELECT "id" FROM "users" INTERSECT ALL SELECT "id" FROM "posts"
   * ```
   */
  intersectAll<R>(
    this: Gate<Dia, Supports<Dia, "INTERSECT_ALL">, "INTERSECT ALL">,
    query: RowSource<R> & SetOpMatch<O, R>,
  ): SelectBuilder<S, O, D, Dia, F>
  intersectAll(this: unknown, query: RowSource<unknown>): unknown {
    return (this as SelectBuilder<S, O, D, Dia, F>).#setOp("INTERSECT ALL", query)
  }

  /**
   * Appends `EXCEPT` with another query that returns the same row shape.
   *
   * @example
   * ```ts
   * db.selectFrom("users").select("id").except(db.selectFrom("posts").select("id")).toSQL()
   * // SELECT "id" FROM "users" EXCEPT SELECT "id" FROM "posts"
   * ```
   */
  except<R>(query: RowSource<R> & SetOpMatch<O, R>): SelectBuilder<S, O, D, Dia, F> {
    return this.#setOp("EXCEPT", query)
  }

  /**
   * Appends `EXCEPT ALL` with another query that returns the same row shape.
   *
   * @example
   * ```ts
   * db.selectFrom("users")
   *   .select("id")
   *   .exceptAll(db.selectFrom("posts").select("id"))
   *   .toSQL()
   * // SELECT "id" FROM "users" EXCEPT ALL SELECT "id" FROM "posts"
   * ```
   */
  exceptAll<R>(
    this: Gate<Dia, Supports<Dia, "EXCEPT_ALL">, "EXCEPT ALL">,
    query: RowSource<R> & SetOpMatch<O, R>,
  ): SelectBuilder<S, O, D, Dia, F>
  exceptAll(this: unknown, query: RowSource<unknown>): unknown {
    return (this as SelectBuilder<S, O, D, Dia, F>).#setOp("EXCEPT ALL", query)
  }

  #setOp(op: SetOperator, query: RowSource<unknown>): SelectBuilder<S, O, D, Dia, F> {
    const operand = query.build()
    if (operand.options !== undefined) {
      throw new InvalidQueryError(
        `option() belongs to the whole statement: call it after .${op.toLowerCase()}(), not on the query passed to it`,
      )
    }
    return this.#next({ setOps: push(this.#state.setOps, { op, query: operand }) })
  }

  /**
   * Adds hints for the whole statement. SQL Server prints them as `OPTION (…)` at the end; the
   * other dialects ignore them. Each call adds hints. In a set operation, call it last.
   *
   * @example
   * ```ts
   * mssqlDb.selectFrom("users")
   *   .select("id")
   *   .option({ mssql: ["RECOMPILE", { maxdop: 1 }] })
   *   .toSQL()
   * // SQL Server: SELECT [id] FROM [users] OPTION (RECOMPILE, MAXDOP 1)
   * ```
   */
  option(options: QueryOptions): SelectBuilder<S, O, D, Dia, F> {
    const mssql = [
      ...(this.#state.options?.mssql ?? []),
      ...(checkQueryOptions(options).mssql ?? []),
    ]
    return mssql.length === 0 ? this : this.#next({ options: Object.freeze({ mssql }) })
  }

  /**
   * Adds a `INNER JOIN`. Give the table, optionally an alias, and the ON condition; or join
   * a query named with `.as()`. The row type of a nullable side becomes nullable.
   *
   * @example
   * ```ts
   * db.selectFrom("users")
   *   .innerJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
   *   .select("name", "title")
   *   .toSQL()
   * // SELECT "name", "title" FROM "users" INNER JOIN "posts" ON ("posts"."userId" =
   * //   "users"."id")
   * ```
   */
  innerJoin<T extends keyof D & string>(
    table: T & Fresh<S, T>,
    on: (
      tables: Tables<Joined<S, TableAlias<T>, SelectRow<D, T>>>,
    ) => ExpressionLike<boolean | null>,
  ): SelectBuilder<Joined<S, TableAlias<T>, SelectRow<D, T>>, O, D, Dia, F>
  innerJoin<T extends keyof D & string, A extends string>(
    table: T,
    alias: Exclude<A, keyof S>,
    on: (tables: Tables<Joined<S, A, SelectRow<D, T>>>) => ExpressionLike<boolean | null>,
  ): SelectBuilder<Joined<S, A, SelectRow<D, T>>, O, D, Dia, F>
  innerJoin<A extends string, R>(
    source: DerivedTable<Exclude<A, keyof S>, R>,
    on: (tables: Tables<Joined<S, A, R>>) => ExpressionLike<boolean | null>,
  ): SelectBuilder<Joined<S, A, R>, O, D, Dia, F>
  innerJoin(...args: unknown[]): unknown {
    return this.#join("INNER", args)
  }

  /**
   * Adds a `LEFT JOIN`. Give the table, optionally an alias, and the ON condition; or join a
   * query named with `.as()`. The row type of a nullable side becomes nullable.
   *
   * @example
   * ```ts
   * db.selectFrom("users")
   *   .leftJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
   *   .select("name", "title")
   *   .toSQL()
   * // SELECT "name", "title" FROM "users" LEFT JOIN "posts" ON ("posts"."userId" =
   * //   "users"."id")
   * ```
   */
  leftJoin<T extends keyof D & string>(
    table: T & Fresh<S, T>,
    on: (
      tables: Tables<Joined<S, TableAlias<T>, SelectRow<D, T>>>,
    ) => ExpressionLike<boolean | null>,
  ): SelectBuilder<Joined<S, TableAlias<T>, NullRow<SelectRow<D, T>>>, O, D, Dia, F>
  leftJoin<T extends keyof D & string, A extends string>(
    table: T,
    alias: Exclude<A, keyof S>,
    on: (tables: Tables<Joined<S, A, SelectRow<D, T>>>) => ExpressionLike<boolean | null>,
  ): SelectBuilder<Joined<S, A, NullRow<SelectRow<D, T>>>, O, D, Dia, F>
  leftJoin<A extends string, R>(
    source: DerivedTable<Exclude<A, keyof S>, R>,
    on: (tables: Tables<Joined<S, A, R>>) => ExpressionLike<boolean | null>,
  ): SelectBuilder<Joined<S, A, NullRow<R>>, O, D, Dia, F>
  leftJoin(...args: unknown[]): unknown {
    return this.#join("LEFT", args)
  }

  /**
   * Adds a `RIGHT JOIN`. Give the table, optionally an alias, and the ON condition; or join
   * a query named with `.as()`. The row type of a nullable side becomes nullable.
   *
   * @example
   * ```ts
   * db.selectFrom("users")
   *   .rightJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
   *   .select("name", "title")
   *   .toSQL()
   * // SELECT "name", "title" FROM "users" RIGHT JOIN "posts" ON ("posts"."userId" =
   * //   "users"."id")
   * ```
   */
  rightJoin<T extends keyof D & string>(
    table: T & Fresh<S, T>,
    on: (
      tables: Tables<Joined<S, TableAlias<T>, SelectRow<D, T>>>,
    ) => ExpressionLike<boolean | null>,
  ): SelectBuilder<Joined<NullScope<S>, TableAlias<T>, SelectRow<D, T>>, O, D, Dia, F>
  rightJoin<T extends keyof D & string, A extends string>(
    table: T,
    alias: Exclude<A, keyof S>,
    on: (tables: Tables<Joined<S, A, SelectRow<D, T>>>) => ExpressionLike<boolean | null>,
  ): SelectBuilder<Joined<NullScope<S>, A, SelectRow<D, T>>, O, D, Dia, F>
  rightJoin<A extends string, R>(
    source: DerivedTable<Exclude<A, keyof S>, R>,
    on: (tables: Tables<Joined<S, A, R>>) => ExpressionLike<boolean | null>,
  ): SelectBuilder<Joined<NullScope<S>, A, R>, O, D, Dia, F>
  rightJoin(...args: unknown[]): unknown {
    return this.#join("RIGHT", args)
  }

  /**
   * Adds a `FULL JOIN`. Give the table, optionally an alias, and the ON condition; or join a
   * query named with `.as()`. The row type of a nullable side becomes nullable.
   *
   * @example
   * ```ts
   * db.selectFrom("users")
   *   .fullJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
   *   .select("name", "title")
   *   .toSQL()
   * // SELECT "name", "title" FROM "users" FULL JOIN "posts" ON ("posts"."userId" =
   * //   "users"."id")
   * ```
   */
  fullJoin<T extends keyof D & string>(
    table: T & Fresh<S, T>,
    on: (
      tables: Tables<Joined<S, TableAlias<T>, SelectRow<D, T>>>,
    ) => ExpressionLike<boolean | null>,
  ): SelectBuilder<Joined<NullScope<S>, TableAlias<T>, NullRow<SelectRow<D, T>>>, O, D, Dia, F>
  fullJoin<T extends keyof D & string, A extends string>(
    table: T,
    alias: Exclude<A, keyof S>,
    on: (tables: Tables<Joined<S, A, SelectRow<D, T>>>) => ExpressionLike<boolean | null>,
  ): SelectBuilder<Joined<NullScope<S>, A, NullRow<SelectRow<D, T>>>, O, D, Dia, F>
  fullJoin<A extends string, R>(
    source: DerivedTable<Exclude<A, keyof S>, R>,
    on: (tables: Tables<Joined<S, A, R>>) => ExpressionLike<boolean | null>,
  ): SelectBuilder<Joined<NullScope<S>, A, NullRow<R>>, O, D, Dia, F>
  fullJoin(...args: unknown[]): unknown {
    return this.#join("FULL", args)
  }

  /**
   * Adds a `CROSS JOIN`, which has no ON condition. Give the table and optionally an alias.
   *
   * @example
   * ```ts
   * db.selectFrom("users").crossJoin("posts").select("name", "title").toSQL()
   * // SELECT "name", "title" FROM "users" CROSS JOIN "posts"
   * ```
   */
  crossJoin<T extends keyof D & string>(
    table: T & Fresh<S, T>,
  ): SelectBuilder<Joined<S, TableAlias<T>, SelectRow<D, T>>, O, D, Dia, F>
  crossJoin<T extends keyof D & string, A extends string>(
    table: T,
    alias: Exclude<A, keyof S>,
  ): SelectBuilder<Joined<S, A, SelectRow<D, T>>, O, D, Dia, F>
  crossJoin<A extends string, R>(
    source: DerivedTable<Exclude<A, keyof S>, R>,
  ): SelectBuilder<Joined<S, A, R>, O, D, Dia, F>
  crossJoin(...args: unknown[]): unknown {
    return this.#join("CROSS", args)
  }

  /**
   * Adds a `INNER JOIN LATERAL` of a query that may read the tables to its left. The
   * callback returns a query or a table function named with `.as()`. Without `on` the condition
   * is `TRUE`. SQL Server prints `CROSS APPLY`, which has no condition: put it in the WHERE of
   * the query. A condition on a table function filters its rows.
   *
   * @example
   * ```ts
   * db.selectFrom("users")
   *   .innerJoinLateral(({ users }) =>
   *     db.selectFrom("posts").select("title").where(({ posts }) => posts.userId.eq(users.id)).limit(1).as("latest"),
   *   )
   *   .select("name", "title")
   *   .toSQL()
   * // SELECT "name", "title" FROM "users" INNER JOIN LATERAL (SELECT "title" FROM
   * //   "posts" WHERE ("userId" = "users"."id") LIMIT $1) AS "latest" ON TRUE
   * // params: [1]
   * // SQL Server: SELECT [name], [title] FROM [users] CROSS APPLY (SELECT TOP (@p0) [title]
   * //   FROM [posts] WHERE ([userId] = [users].[id])) AS [latest]
   * ```
   */
  innerJoinLateral<A extends string, R>(
    source: (tables: Tables<S>) => DerivedTable<Exclude<A, keyof S>, R>,
    on?: (tables: Tables<Joined<S, A, R>>) => ExpressionLike<boolean | null>,
  ): SelectBuilder<Joined<S, A, R>, O, D, Dia, F> {
    return this.#join("INNER", [source, on], true) as SelectBuilder<Joined<S, A, R>, O, D, Dia, F>
  }

  /**
   * Adds a `LEFT JOIN LATERAL` of a query that may read the tables to its left. The callback
   * returns a query or a table function named with `.as()`. Without `on` the condition is
   * `TRUE`. SQL Server prints `OUTER APPLY`, which has no condition: put it in the WHERE of the
   * query. A condition on a table function filters its rows.
   *
   * @example
   * ```ts
   * db.selectFrom("users")
   *   .leftJoinLateral(({ users }) =>
   *     db.selectFrom("posts").select("title").where(({ posts }) => posts.userId.eq(users.id)).limit(1).as("latest"),
   *   )
   *   .select("name", "title")
   *   .toSQL()
   * // SELECT "name", "title" FROM "users" LEFT JOIN LATERAL (SELECT "title" FROM "posts"
   * //   WHERE ("userId" = "users"."id") LIMIT $1) AS "latest" ON TRUE
   * // params: [1]
   * // SQL Server: SELECT [name], [title] FROM [users] OUTER APPLY (SELECT TOP (@p0) [title]
   * //   FROM [posts] WHERE ([userId] = [users].[id])) AS [latest]
   * ```
   */
  leftJoinLateral<A extends string, R>(
    source: (tables: Tables<S>) => DerivedTable<Exclude<A, keyof S>, R>,
    on?: (tables: Tables<Joined<S, A, R>>) => ExpressionLike<boolean | null>,
  ): SelectBuilder<Joined<S, A, NullRow<R>>, O, D, Dia, F> {
    return this.#join("LEFT", [source, on], true) as SelectBuilder<
      Joined<S, A, NullRow<R>>,
      O,
      D,
      Dia,
      F
    >
  }

  /**
   * Adds a `CROSS JOIN LATERAL` of a query that may read the tables to its left. The
   * callback returns a query or a table function named with `.as()`. SQL Server prints
   * `CROSS APPLY`.
   *
   * @example
   * ```ts
   * db.selectFrom("users")
   *   .crossJoinLateral(({ users }) =>
   *     db.selectFrom("posts").select("title").where(({ posts }) => posts.userId.eq(users.id)).limit(1).as("latest"),
   *   )
   *   .select("name", "title")
   *   .toSQL()
   * // SELECT "name", "title" FROM "users" CROSS JOIN LATERAL (SELECT "title" FROM
   * //   "posts" WHERE ("userId" = "users"."id") LIMIT $1) AS "latest"
   * // params: [1]
   * ```
   */
  crossJoinLateral<A extends string, R>(
    source: (tables: Tables<S>) => DerivedTable<Exclude<A, keyof S>, R>,
  ): SelectBuilder<Joined<S, A, R>, O, D, Dia, F> {
    return this.#join("CROSS", [source], true) as SelectBuilder<Joined<S, A, R>, O, D, Dia, F>
  }

  #join(type: JoinType, args: unknown[], lateral = false): SelectBuilder<unknown, O, D, Dia, F> {
    const [first, second, third] = args
    if (this.#state.from === undefined) {
      throw new InvalidQueryError("a join needs a table before it: this query has no FROM")
    }
    let table: JoinNode["table"]
    let alias: string
    let on: unknown
    if (typeof first === "function") {
      const source = first(this.#tables()())
      if (!(source instanceof DerivedTable)) {
        throw new InvalidArgumentError(
          "A lateral join callback must return a query or a table function named with .as().",
        )
      }
      table = source.node
      alias = source.alias
      on = second
    } else if (first instanceof DerivedTable) {
      table = first.node
      alias = first.alias
      on = second
    } else {
      const given = typeof second === "string" ? second : undefined
      on = given === undefined ? second : third
      table = tableRefOf(first as string, given)
      alias = table.alias ?? table.name
    }
    if (toArray(this.#state.aliases).includes(alias)) {
      throw new ConflictingClausesError(
        `"${alias}" is already in this query. Join the same table twice under another name: .${type.toLowerCase()}Join("table", "other", ...).`,
      )
    }
    const onNode =
      type === "CROSS"
        ? undefined
        : lateral && on === undefined
          ? TRUE
          : predicateNode(on, `.${type.toLowerCase()}Join`, this.#tables(table))
    const join: JoinNode = Object.freeze({
      type: "join",
      joinType: type,
      table,
      ...(onNode ? { on: onNode } : {}),
      ...(lateral ? { lateral: true } : {}),
    })
    return this.#into<unknown, O, D>({
      ...this.#state,
      joins: push(this.#state.joins, join),
      aliases: push(this.#state.aliases, alias),
      sourceCount: this.#state.sourceCount + 1,
    })
  }

  /**
   * Applies `apply` only when `condition` is true. Columns it adds are optional in the row
   * type.
   *
   * @example
   * ```ts
   * const onlyActive = true
   * db.selectFrom("users")
   *   .select("id")
   *   .$if(onlyActive, (q) => q.where(({ users }) => users.active.eq(true)))
   *   .toSQL()
   * // SELECT "id" FROM "users" WHERE ("active" = $1)
   * // params: [true]
   * ```
   */
  $if<O2>(
    condition: boolean,
    apply: (query: SelectBuilder<S, O, D, Dia, F>) => SelectBuilder<S, O2, D, Dia, F>,
  ): SelectBuilder<S, IfRow<O, O2>, D, Dia, F> {
    return (condition ? apply(this) : this) as unknown as SelectBuilder<S, IfRow<O, O2>, D, Dia, F>
  }

  /**
   * Keyset pagination on the ordering keys: the page after (or before) the last row seen.
   * Several keys expand to `a > ? OR (a = ? AND b > ?)`, which every dialect accepts. It
   * sets ORDER BY itself.
   *
   * @example
   * ```ts
   * db.selectFrom("users")
   *   .select("id", "name")
   *   .cursor(({ users }) => users.id.asc(), { after: 10, limit: 20 })
   *   .toSQL()
   * // SELECT "id", "name" FROM "users" WHERE ("id" > $1) ORDER BY "id" ASC LIMIT $2
   * // params: [10, 20]
   * ```
   */
  cursor<const K extends Ordering | readonly Ordering[]>(
    by: (tables: Tables<S>) => K,
    page: { after?: CursorValue<K>; before?: CursorValue<K>; limit: number },
  ): SelectBuilder<S, O, D, Dia, F> {
    if (page.after !== undefined && page.before !== undefined) {
      throw new ConflictingClausesError(".cursor() takes after or before, not both.")
    }
    if (this.#state.orderBy !== undefined) {
      throw new ConflictingClausesError(
        "cursor() sets ORDER BY itself; remove the earlier orderBy()",
      )
    }
    const returned: unknown = by(this.#tables()() as Tables<S>)
    const keys = (Array.isArray(returned) ? returned : [returned]) as Ordering[]
    if (keys.length === 0) throw new EmptyQueryError(".cursor() needs at least one ordering key.")
    const backward = page.before !== undefined
    const terms = keys.map((key) =>
      key instanceof OrderTerm
        ? key
        : new OrderTerm<unknown>(expressionNode(key, ".cursor()"), "ASC"),
    )
    const given = backward ? page.before : page.after
    let next = this.#next({}) as SelectBuilder<S, O, D, Dia, F>
    if (given !== undefined) {
      const values = (Array.isArray(returned) ? given : [given]) as unknown[]
      if (values.length !== terms.length) {
        throw new InvalidQueryError(
          `.cursor() has ${terms.length} ordering keys but ${values.length} values.`,
        )
      }
      const alternatives = terms.map((term, i) => {
        const equal = terms.slice(0, i).map((t, j) => cursorCompare(t, "eq", values[j], j))
        const ahead = (term.direction === "ASC") !== backward
        return and(...equal, cursorCompare(term, ahead ? "gt" : "lt", values[i], i))
      })
      next = next.where(or(...alternatives))
    }
    for (const term of terms) {
      const direction = backward ? (term.direction === "ASC" ? "DESC" : "ASC") : term.direction
      next = next.#next({
        orderBy: push(next.#state.orderBy, Object.freeze({ expr: term.node, direction })),
      })
    }
    const limited = next.limit(page.limit)
    const keyset: Keyset = {
      terms,
      given: given !== undefined,
      orderBy: limited.#state.orderBy,
      limit: limited.#state.limit!,
      pageSize: page.limit,
    }
    return limited.#next({ reversed: backward, keyset })
  }

  /**
   * Adds a recursive common table expression: the seed query, then a step that reads the CTE
   * itself. Rows are combined with `UNION ALL`, or `UNION` with `{ distinct: true }`.
   *
   * @example
   * ```ts
   * db.selectFrom("users")
   *   .withRecursive(
   *     "nums",
   *     db.selectFrom("users").select(({ users }) => ({ n: users.age })),
   *     (self) =>
   *       self.selectFrom("nums").select(({ nums }) => ({ n: nums.n.add(1) })).where(({ nums }) => nums.n.lt(10)),
   *   )
   *   .innerJoin("nums", ({ users, nums }) => nums.n.eq(users.age))
   *   .select("id")
   *   .toSQL()
   * // WITH RECURSIVE "nums" AS (SELECT "age" AS "n" FROM "users" UNION ALL SELECT ("n" +
   * //   $1) AS "n" FROM "nums" WHERE ("n" < $2)) SELECT "id" FROM "users" INNER JOIN
   * //   "nums" ON ("nums"."n" = "users"."age")
   * // params: [1, 10]
   * ```
   */
  withRecursive<
    N extends string,
    R,
    R2,
    Ord extends string = never,
    Cycle extends string = never,
    Path extends string = never,
  >(
    name: N,
    seed: RowSource<R>,
    step: (root: QueryRoot<D & { [K in N]: R }, Dia, never>) => RowSource<R2> & StepMatch<R, R2>,
    options?: RecursiveOptions<NoInfer<R>, Ord, Cycle, Path>,
  ): SelectBuilder<S, O, D & { [K in N]: RecursiveRow<R, Ord, Cycle, Path> }, Dia, F> {
    const cte = recursiveCte(this.#ctx, this.#ctes(), name, seed, step, options)
    return this.#withCte<N, RecursiveRow<R, Ord, Cycle, Path>>(cte)
  }

  /**
   * Removes every `where()` and `orWhere()` condition added so far.
   *
   * @example
   * ```ts
   * db.selectFrom("users")
   *   .select("id")
   *   .where(({ users }) => users.age.gte(18))
   *   .clearWhere()
   *   .toSQL()
   * // SELECT "id" FROM "users"
   * ```
   */
  clearWhere(): SelectBuilder<S, O, D, Dia, F> {
    return this.#next({ where: undefined })
  }

  /**
   * Removes the ordering added so far.
   *
   * @example
   * ```ts
   * db.selectFrom("users").select("id").orderBy("name").clearOrderBy().toSQL()
   * // SELECT "id" FROM "users"
   * ```
   */
  clearOrderBy(): SelectBuilder<S, O, D, Dia, F> {
    return this.#next({ orderBy: undefined })
  }

  /**
   * Removes the limit.
   *
   * @example
   * ```ts
   * db.selectFrom("users").select("id").limit(10).clearLimit().toSQL()
   * // SELECT "id" FROM "users"
   * ```
   */
  clearLimit(): SelectBuilder<S, O, D, Dia, F> {
    return this.#next({ limit: undefined, withTies: false })
  }

  /**
   * Removes the offset.
   *
   * @example
   * ```ts
   * db.selectFrom("users").select("id").limit(10).offset(20).clearOffset().toSQL()
   * // SELECT "id" FROM "users" LIMIT $1
   * // params: [10]
   * ```
   */
  clearOffset(): SelectBuilder<S, O, D, Dia, F> {
    return this.#next({ offset: undefined })
  }

  /**
   * Removes the grouping.
   *
   * @example
   * ```ts
   * db.selectFrom("posts").select("userId").groupBy("userId").clearGroupBy().toSQL()
   * // SELECT "userId" FROM "posts"
   * ```
   */
  clearGroupBy(): SelectBuilder<S, O, D, Dia, F> {
    return this.#next({ groupBy: undefined })
  }

  /**
   * Removes the HAVING conditions.
   *
   * @example
   * ```ts
   * db.selectFrom("posts")
   *   .select("userId")
   *   .groupBy("userId")
   *   .having(() => count().gt(1))
   *   .clearHaving()
   *   .toSQL()
   * // SELECT "userId" FROM "posts" GROUP BY "userId"
   * ```
   */
  clearHaving(): SelectBuilder<S, O, D, Dia, F> {
    return this.#next({ having: undefined })
  }

  /**
   * Removes the selected columns, so a different set can be chosen. The row type is empty
   * until `select()` is called again.
   *
   * @example
   * ```ts
   * db.selectFrom("users").select("id").clearSelect().select("name").toSQL()
   * // SELECT "name" FROM "users"
   * ```
   */
  clearSelect(): SelectBuilder<S, NoColumns, D, Dia, F> {
    return this.#next<S, NoColumns, D>({ columns: undefined })
  }

  /**
   * Passes the builder to `fn` and returns what `fn` returns. Use it to keep a reusable
   * piece of a query in a function.
   *
   * @example
   * ```ts
   * db.selectFrom("users")
   *   .select("id")
   *   .$call((q) => q.where(({ users }) => users.active.eq(true)))
   *   .toSQL()
   * // SELECT "id" FROM "users" WHERE ("active" = $1)
   * // params: [true]
   * ```
   */
  $call<R>(fn: (query: SelectBuilder<S, O, D, Dia, F>) => R): R {
    return fn(this)
  }

  /**
   * Names the query so it can be a source: `selectFrom()` and the joins take the result.
   *
   * @example
   * ```ts
   * const latest = db.selectFrom("posts").select("userId", "title").as("latest")
   * db.selectFrom(latest).select("title").toSQL()
   * // SELECT "title" FROM (SELECT "userId", "title" FROM "posts") AS "latest"
   * ```
   */
  as<A extends string>(alias: A): DerivedTable<A, O> {
    return new DerivedTable<A, O>(alias, this.build())
  }

  /**
   * Returns the frozen query node. `db.compile(node)` prints it.
   *
   * @example
   * ```ts
   * const node = db.selectFrom("users").select("id").build()
   * db.compile(node)
   * // SELECT "id" FROM "users"
   * ```
   */
  build(): SelectNode {
    return deepFreeze(this.#node())
  }

  /** The statement before it is frozen, for what no code outside sumak sees. */
  #node(): SelectNode {
    return this.#draft().node
  }

  #draft(): Draft<SelectNode> {
    if (this.#built) return this.#built
    const st = this.#state
    const node: SelectNode = {
      type: "select",
      distinct: st.distinct,
      columns: toArray(st.columns),
      from: st.from,
      joins: toArray(st.joins),
      groupBy: toArray(st.groupBy),
      orderBy: toArray(st.orderBy),
      ctes: toArray(st.ctes),
    }
    if (st.distinctOn) node.distinctOn = [...st.distinctOn]
    if (st.where) node.where = st.where
    if (st.having) node.having = st.having
    if (st.limit) node.limit = st.limit
    if (st.withTies) node.withTies = true
    if (st.offset) node.offset = st.offset
    if (st.lock) node.lock = st.lock
    if (st.windows) node.windows = toArray(st.windows)
    if (st.flags !== 0) node.flags = st.flags
    if (st.softDeleteMode) node.softDeleteMode = st.softDeleteMode
    if (st.crossTenantReason !== undefined) node.crossTenantReason = st.crossTenantReason
    if (st.label !== undefined) node.label = st.label
    if (st.options) node.options = st.options
    let compound: SelectNode = node
    for (const next of toArray(st.setOps)) compound = attachSetOp(compound, next)
    if (compound.setOp) node.setOp = compound.setOp
    const alias = st.sourceCount === 1 ? toArray(st.aliases)[0]! : undefined
    if (st.groupBy !== undefined || node.distinct || node.distinctOn !== undefined) {
      // Which values are shared is part of the text, so it is settled before the text is looked up.
      this.#built = new Draft(shareGroupValues(alias ? unqualify(node, alias) : node))
    } else this.#built = new Draft(node, alias)
    return this.#built
  }

  /**
   * Compiles the query to `{ sql, params }`. Nothing is sent to the database. `pretty` puts each
   * clause on a line of its own and indents nested selects.
   *
   * @example
   * ```ts
   * db.selectFrom("users").select("id").where(({ users }) => users.age.gte(18)).toSQL()
   * // SELECT "id" FROM "users" WHERE ("age" >= $1)
   * // params: [18]
   *
   * db.selectFrom("users").select("id").where(({ users }) => users.age.gte(18)).toSQL({ pretty: true })
   * // SELECT "id"
   * // FROM "users"
   * // WHERE ("age" >= $1)
   * // params: [18]
   * ```
   */
  toSQL(options?: { pretty?: boolean }): CompiledQuery {
    return options?.pretty === true
      ? this.#ctx.compile(this.#node(), undefined, { pretty: true })
      : compileDraft(this.#ctx, this.#draft())
  }

  /**
   * The query as text with every value written into it, for a log or a database console. Do not
   * execute it: the run methods bind the values.
   *
   * @example
   * ```ts
   * db.selectFrom("users").select("id").where(({ users }) => users.name.eq("O'Brien")).toDebugSQL()
   * // SELECT "id" FROM "users" WHERE ("name" = 'O''Brien')
   * ```
   */
  toDebugSQL(): string {
    return this.#ctx.compile(this.#node(), undefined, { inline: true }).sql
  }

  /**
   * Checks every row against a Standard Schema (zod, valibot, arktype, `sumak/validate`) before it
   * is returned, and returns what the schema makes of it. A row the schema refuses throws
   * `ResultValidationError`. It runs where rows are read: `.many()`, `.one()`, `.first()`, `.stream()`,
   * `.page()`, `.paginate()` and `toCompiled()`; a subquery is not checked. A second call replaces the
   * first schema.
   *
   * @example
   * ```ts
   * import { z } from "zod"
   *
   * const rows = await db.selectFrom("users").select("id", "age")
   *   .validateWith(z.object({ id: z.number(), age: z.number().nullable() }))
   *   .many()
   * // SELECT "id", "age" FROM "users"
   * ```
   */
  validateWith<V extends StandardSchemaV1>(
    schema: V,
  ): SelectBuilder<S, StandardSchemaOutput<V>, D, Dia, F> {
    assertStandardSchema(schema)
    return this.#next<S, StandardSchemaOutput<V>>({ rowSchema: schema })
  }

  /**
   * Gives the named columns of the row a narrower type. Types only: the statement is the same and
   * nothing is checked at run time, so a wrong type here is a wrong row there. A type that does not
   * fit the current one is a type error.
   *
   * @example
   * ```ts
   * db.selectFrom("users").select("id", "age")
   *   .$narrowType<{ age: 18 | 21 }>()
   *   .toSQL()
   * // SELECT "id", "age" FROM "users"
   * ```
   */
  $narrowType<N extends Narrowing<O, N>>(): SelectBuilder<S, Narrowed<O, N>, D, Dia, F> {
    return this as unknown as SelectBuilder<S, Narrowed<O, N>, D, Dia, F>
  }

  /**
   * Takes `null` out of the named columns. Types only: nothing is checked at run time.
   *
   * @example
   * ```ts
   * db.selectFrom("users").select("id", "age")
   *   .$notNull<"age">()
   *   .toSQL()
   * // SELECT "id", "age" FROM "users"
   * ```
   */
  $notNull<K extends keyof O>(): SelectBuilder<S, NotNullRow<O, K>, D, Dia, F> {
    return this as unknown as SelectBuilder<S, NotNullRow<O, K>, D, Dia, F>
  }

  /**
   * Replaces the row type. Types only: nothing is checked at run time, and any type is accepted.
   *
   * @example
   * ```ts
   * db.selectFrom("users").select("id", "age")
   *   .$castTo<{ id: number; age: number }>()
   *   .toSQL()
   * // SELECT "id", "age" FROM "users"
   * ```
   */
  $castTo<R>(): SelectBuilder<S, R, D, Dia, F> {
    return this as unknown as SelectBuilder<S, R, D, Dia, F>
  }

  /**
   * Runs the query and returns every row. Needs a `driver`; without one it throws
   * `MissingDriverError`.
   *
   * @example
   * ```ts
   * const rows = await db.selectFrom("users").select("id", "name").many()
   * // SELECT "id", "name" FROM "users"
   * ```
   */
  async many(options?: RunOptions): Promise<O[]> {
    return (await validatedRows(this.#state.rowSchema, await this.#fetch(options))) as O[]
  }

  async #fetch(options?: RunOptions): Promise<Row[]> {
    const exec = this.#executor()
    const driver = exec.driver()
    const { query, transform } = rowQuery(this.#ctx, exec, this.#draft())
    const rows = await runQuery(driver, query, transform, options, exec.runContext?.())
    return this.#state.reversed ? rows.toReversed() : rows
  }

  /**
   * Runs the query and returns the one row it must produce: `NotFoundError` for none,
   * `TooManyRowsError` for more. `error` replaces the thrown error.
   *
   * @example
   * ```ts
   * const user = await db.selectFrom("users")
   *   .select("id", "name")
   *   .where(({ users }) => users.id.eq(1))
   *   .one()
   * // SELECT "id", "name" FROM "users" WHERE ("id" = $1)
   * // params: [1]
   * ```
   */
  async one(options?: OneOptions): Promise<O> {
    const exec = this.#executor()
    const driver = exec.driver()
    const { query, transform } = rowQuery(this.#ctx, exec, this.#boundedBy(2))
    const row = await runOne(driver, query, transform, options, exec.runContext?.())
    return (await validatedRow(this.#state.rowSchema, row, 0)) as unknown as O
  }

  /**
   * Runs the query and returns the first row, or `null` when there is none.
   *
   * @example
   * ```ts
   * const user = await db.selectFrom("users").select("id", "name").orderBy("id").first()
   * // SELECT "id", "name" FROM "users" ORDER BY "id" ASC
   * ```
   */
  async first(options?: RunOptions): Promise<O | null> {
    if (this.#state.reversed) return this.#checked((await this.#fetch(options)).at(0) ?? null)
    const exec = this.#executor()
    const driver = exec.driver()
    const { query, transform } = rowQuery(this.#ctx, exec, this.#boundedBy(1))
    const row = await runFirst(driver, query, transform, options, exec.runContext?.())
    return this.#checked(row)
  }

  #boundedBy(n: 1 | 2): Draft {
    const limited = (this.#limited ??= {})
    return (limited[n] ??= this.#draft().bounded(n))
  }

  async #checked(row: Row | null): Promise<O | null> {
    return (row && (await validatedRow(this.#state.rowSchema, row, 0))) as O | null
  }

  /**
   * Runs a query that counts the rows this one returns, and returns the number. A limit and an
   * offset count too: remove them for the total of a page, with `clearLimit()` and
   * `clearOffset()`. An ordering that changes nothing is left out.
   *
   * @example
   * ```ts
   * const total = await db.selectFrom("users").select("name").distinct().count()
   * // SELECT COUNT(*) AS "count" FROM (SELECT DISTINCT "name" FROM "users") AS "sumak_count"
   * ```
   */
  async count(options?: RunOptions): Promise<number> {
    return await runCount(this.#ctx, countOf(this.build(), this.#sources()), options)
  }

  /**
   * Returns the SQL that `count()` runs. It needs no driver.
   *
   * @example
   * ```ts
   * db.selectFrom("users").select("id", "name").whereEq({ active: true }).toCountSQL()
   * // SELECT COUNT(*) AS "count" FROM (SELECT 1 AS "sumak_one" FROM "users" WHERE
   * //   ("active" = $1)) AS "sumak_count"
   * // params: [true]
   * ```
   */
  toCountSQL(): CompiledQuery {
    return this.#ctx.compile(countOf(this.build(), this.#sources()))
  }

  /**
   * Runs the query and yields rows one at a time, holding at most about `batchSize` (default 100)
   * of them. The driver must be able to stream, or the first read throws
   * `UnsupportedDriverFeatureError`. A `break` stops the query.
   *
   * While a stream is open its connection may be able to run nothing else: inside a transaction
   * another statement then throws `InvalidQueryError`, and on a driver with a single connection
   * another statement of the same instance waits for the stream, so do not await one in the loop.
   *
   * @example
   * ```ts
   * for await (const row of db.selectFrom("users").select("id", "name").stream({ batchSize: 500 })) {
   *   console.log(row.name)
   * }
   * // SELECT "id", "name" FROM "users"
   * ```
   */
  stream(options?: StreamOptions): AsyncIterable<O> {
    const exec = this.#executor()
    exec.assertStreamable?.()
    return this.#rows(exec, options)
  }

  [BATCH](): BatchEntry<O[]> {
    const { reversed, rowSchema } = this.#state
    return batchEntry(this.#ctx, this.#node(), { reversed, rowSchema })
  }

  async *#rows(exec: SumakExecutor, options?: StreamOptions): AsyncIterable<O> {
    if (this.#state.reversed) {
      assertStreams(exec.driver())
      for (const [i, row] of (await this.#fetch(options)).entries())
        yield (await validatedRow(this.#state.rowSchema, row, i)) as O
      return
    }
    let index = 0
    const driver = exec.driver()
    const { query, transform } = rowQuery(this.#ctx, exec, this.#draft())
    for await (const row of runStream(driver, query, transform, options, exec.runContext?.())) {
      yield (await validatedRow(this.#state.rowSchema, row, index++)) as O
    }
  }

  /**
   * Reads one page of a `.cursor()` query and returns it with the cursors of its neighbours:
   * `{ rows, hasNext, hasPrev, startCursor, endCursor }`. Pass `endCursor` as `after` for the next
   * page and `startCursor` as `before` for the previous one. A cursor that is damaged, or that
   * belongs to another ordering, throws `InvalidCursorError` before a statement runs.
   *
   * The keys must be `.notNull()` columns of the FROM table that include its primary key or a
   * unique constraint. A timestamp or a numeric key keeps every digit the database has. A cursor
   * holds the key values and anyone can read them; `secret` signs it, so nobody can change them.
   * A column `dataMasking` masks cannot be a key: `.page()` throws `InvalidQueryError`.
   * A join that repeats a row of the FROM table can lose rows between two pages.
   *
   * @example
   * ```ts
   * const page = (after: string | null) =>
   *   db.selectFrom("users")
   *     .select("name")
   *     .cursor(({ users }) => [users.name.desc(), users.id], { limit: 20 })
   *     .page({ after, secret: process.env.CURSOR_SECRET })
   *
   * const first = await page(null)
   * // SELECT "name", "name" AS "sumak_c0", "id" AS "sumak_c1" FROM "users"
   * //   ORDER BY "name" DESC, "id" ASC LIMIT $1
   * // params: [21]
   * const second = await page(first.endCursor)
   * // ... WHERE (("name" < $1) OR (("name" = $2) AND ("id" > $3))) ORDER BY ... LIMIT $4
   * // params: ["Ada", "Ada", 7, 21]
   * ```
   */
  async page(options: CursorPageOptions = {}): Promise<CursorPage<O>> {
    const st = this.#state
    const { keyset } = st
    if (keyset === undefined) {
      throw new InvalidQueryError(".page() needs .cursor(keys, { limit }) before it.")
    }
    if (keyset.given) {
      throw new ConflictingClausesError(
        ".page() takes the position itself: leave after and before out of .cursor().",
      )
    }
    if (st.orderBy !== keyset.orderBy || st.limit !== keyset.limit || st.offset !== undefined) {
      throw new ConflictingClausesError(
        ".page() uses the ordering and the limit of .cursor(); remove orderBy(), limit() and offset().",
      )
    }
    const limit = positiveInteger(keyset.pageSize, ".page(): the limit")
    const dialect = this.#ctx.dialect.name
    const keys = pageKeys(this.#ctx, this.build(), toArray(st.aliases)[0]!, keyset.terms)
    const position = await positionOf(keys, options, dialect)
    const backward = position?.backward === true

    let query = this.limit(limit + 1).#next({
      columns: st.columns ?? push(undefined, { type: "star" } as ExpressionNode),
    }) as SelectBuilder<S, O, D, Dia, F>
    if (position !== undefined) query = query.where(beyond(keys, position.values, backward))
    if (backward) query = query.#next({ orderBy: flipped(st.orderBy) })
    const visible = query.build()
    let columns = query.#state.columns
    for (const column of hiddenColumns(keys)) columns = push(columns, column)
    const ast = query.#next({ columns }).build()

    const exec = this.#executor()
    const transform = resultTransformer(
      exec,
      deriveResultContext(visible, schemaTableKeys(this.#ctx.schema)),
    )
    const untouched: RowTransformer = (rows) => rows
    if (transform.hints !== undefined) untouched.hints = transform.hints
    const read = await runQuery(
      exec.driver(),
      this.#ctx.compile(ast),
      untouched,
      runOptionsOf(options),
      exec.runContext?.(),
    )
    const more = read.length > limit
    const page = read.slice(0, limit)
    if (backward) page.reverse()
    const cursorAt = (row: Row | undefined): Promise<string> | null =>
      row === undefined ? null : cursorOf(keys, row, options.secret)
    const startCursor = await cursorAt(page[0])
    const endCursor = await cursorAt(page.at(-1))
    const rows = transform(page.map((row) => withoutHidden(keys, row)))
    return {
      rows: (await validatedRows(st.rowSchema, rows)) as O[],
      hasNext: backward || more,
      hasPrev: backward ? more : position !== undefined,
      startCursor,
      endCursor,
    }
  }

  /**
   * Reads page `page` (from 1) of `pageSize` rows and counts all of them in a second statement:
   * `{ rows, total, page, pageSize, pageCount }`. The count keeps the joins and the conditions; a
   * query that is distinct, grouped, aggregated or a set operation is counted as a subquery. A page
   * past the end has no rows and the real total. Add an `orderBy()` that no two rows share, or a
   * row can be on two pages.
   *
   * @example
   * ```ts
   * const { rows, total, pageCount } = await db.selectFrom("users")
   *   .select("id", "name")
   *   .where(({ users }) => users.active.eq(true))
   *   .orderBy("id")
   *   .paginate({ page: 2, pageSize: 20 })
   * // SELECT "id", "name" FROM "users" WHERE ("active" = $1) ORDER BY "id" ASC LIMIT $2 OFFSET $3
   * // params: [true, 20, 20]
   * // SELECT COUNT(*) AS "sumak_total" FROM "users" WHERE ("active" = $1)
   * // params: [true]
   * ```
   */
  async paginate(options: OffsetPageOptions): Promise<OffsetPage<O>> {
    const page = positiveInteger(options.page, ".paginate(): page")
    const pageSize = positiveInteger(options.pageSize, ".paginate(): pageSize")
    if (this.#state.limit !== undefined || this.#state.offset !== undefined) {
      throw new ConflictingClausesError(
        ".paginate() sets LIMIT and OFFSET itself; remove limit(), offset() and cursor().",
      )
    }
    const call = runOptionsOf(options)
    const exec = this.#executor()
    const rows = await this.limit(pageSize)
      .offset((page - 1) * pageSize)
      .many(call)
    const [counted] = await runQuery(
      exec.driver(),
      this.#ctx.compile(totalQuery(this.build())),
      (read) => read,
      call,
      exec.runContext?.(),
    )
    const total = countCodec.decode(counted?.[TOTAL], this.#ctx.dialect.name)
    return { rows, total, page, pageSize, pageCount: Math.ceil(total / pageSize) }
  }

  /**
   * Returns an `EXPLAIN` of the query. `analyze` runs it and reports real timings.
   *
   * @example
   * ```ts
   * db.selectFrom("users").select("id").explain({ analyze: true }).toSQL()
   * // EXPLAIN ANALYZE SELECT "id" FROM "users"
   * ```
   */
  explain(options?: {
    analyze?: boolean
    format?: "TEXT" | "JSON" | "YAML" | "XML"
  }): ExplainBuilder {
    const node: ExplainNode = {
      type: "explain",
      statement: this.build(),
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

  /**
   * Builds the SQL once. The returned function fills the `placeholder()` values and returns
   * `{ sql, params }`.
   *
   * @example
   * ```ts
   * const byId = db
   *   .selectFrom("users")
   *   .select("id", "name")
   *   .where(({ users }) => users.id.eq(placeholder("id")))
   *   .toCompiled<{ id: number }>()
   * byId({ id: 7 })
   * // SELECT "id", "name" FROM "users" WHERE ("id" = $1)
   * ```
   */
  toCompiled<P extends Record<string, unknown> = Record<string, unknown>>(): CompiledQueryFn<P, O> {
    return compiledFor<P, O>(
      this.build(),
      "queryRoot()",
      this.#ctx.dialect.createPrinter(),
      this.#ctx.compile,
      this.#ctx.executor,
      this.#state.rowSchema,
    )
  }

  #executor() {
    const exec = this.#ctx.executor
    if (!exec) {
      throw new MissingDriverError()
    }
    return exec
  }
}

function runOptionsOf({ signal, timeoutMs, label }: RunOptions): RunOptions {
  return {
    ...(signal === undefined ? {} : { signal }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(label === undefined ? {} : { label }),
  }
}

function cursorCompare(
  term: OrderTerm<unknown>,
  op: "eq" | "gt" | "lt",
  value: unknown,
  index: number,
): Expression<boolean> {
  if (value === null || value === undefined) {
    throw new InvalidArgumentError(
      `.cursor(): value ${index} is ${String(value)}; a keyset cannot hold NULL.`,
    )
  }
  return new Expression(term.node)[op](value as {})
}

function recursiveCte<N extends string, R, R2, D, Dia extends SQLDialect>(
  ctx: QueryContext,
  outer: readonly VisibleCte[],
  name: N,
  seed: RowSource<R>,
  step: (root: QueryRoot<D & { [K in N]: R }, Dia, never>) => RowSource<R2> & StepMatch<R, R2>,
  options: RecursiveOptions<R> | undefined,
): CTENode {
  const first = seed.build()
  const visible = [...outer, { name, query: first }]
  const inner = step(new QueryRoot<D & { [K in N]: R }, Dia, never>(ctx, undefined, visible))
  const query = attachSetOp(first, {
    op: options?.distinct === true ? "UNION" : "UNION ALL",
    query: inner.build(),
  })
  return withSearchAndCycle({ name, query: deepFreeze(query), recursive: true }, options)
}

/** `Source`: the tables and relations `.with({ ... })` reads; `never` where it cannot be used. */
export class QueryRoot<D, Dia extends SQLDialect = SQLDialect, Source = any> {
  readonly #ctx: QueryContext
  readonly #ctes: Chain<CTENode> | undefined
  readonly #outer: readonly VisibleCte[]

  constructor(ctx: QueryContext, ctes?: Chain<CTENode>, outer: readonly VisibleCte[] = []) {
    this.#ctx = ctx
    this.#ctes = ctes
    this.#outer = outer
  }

  #visible(): VisibleCte[] {
    return [...this.#outer, ...toArray(this.#ctes)]
  }

  /**
   * Starts a SELECT. Give a table, optionally with an alias, or a query named with `.as()`.
   *
   * @example
   * ```ts
   * db.selectFrom("users").select("id").toSQL()
   * // SELECT "id" FROM "users"
   *
   * db.selectFrom("users", "u").select("id").toSQL()
   * // SELECT "id" FROM "users" AS "u"
   *
   * mysqlDb.selectFrom("users", { hints: { mysql: { useIndex: ["users_name"] } } })
   *   .select("id")
   *   .toSQL()
   * // MySQL: SELECT `id` FROM `users` USE INDEX (`users_name`)
   * ```
   */
  selectFrom<T extends keyof D & string>(
    table: T,
  ): SelectBuilder<{ [K in TableAlias<T>]: SelectRow<D, T> }, NoColumns, D, Dia, FromOf<Source, T>>
  selectFrom<T extends keyof D & string, A extends string>(
    table: T,
    alias: A,
  ): SelectBuilder<{ [K in A]: SelectRow<D, T> }, NoColumns, D, Dia, FromOf<Source, T>>
  selectFrom<T extends keyof D & string>(
    table: T,
    options: FromOptions,
  ): SelectBuilder<{ [K in TableAlias<T>]: SelectRow<D, T> }, NoColumns, D, Dia, FromOf<Source, T>>
  selectFrom<T extends keyof D & string, A extends string>(
    table: T,
    alias: A,
    options: FromOptions,
  ): SelectBuilder<{ [K in A]: SelectRow<D, T> }, NoColumns, D, Dia, FromOf<Source, T>>
  selectFrom<A extends string, R>(
    source: DerivedTable<A, R> | GraphSource<A, R>,
  ): SelectBuilder<{ [K in A]: R }, NoColumns, D, Dia, never>
  selectFrom(
    table: string | DerivedTable<string, unknown> | GraphSource<string, unknown>,
    second?: string | FromOptions,
    third?: FromOptions,
  ): unknown {
    const alias = typeof second === "string" ? second : undefined
    const hints = (typeof second === "object" ? second : third)?.hints
    let from: NonNullable<State["from"]>
    let name: string
    if (typeof table === "string") {
      const ref = tableRefOf(table, alias)
      from = hints === undefined ? ref : Object.freeze({ ...ref, hints: checkTableHints(hints) })
      name = ref.alias ?? ref.name
    } else if (table instanceof DerivedTable || table instanceof GraphSource) {
      from = table.node
      name = table.alias
    } else {
      throw new InvalidArgumentError("selectFrom() takes a table name or a query named with .as().")
    }
    return this.#start({ from, aliases: { head: name, tail: undefined }, sourceCount: 1 })
  }

  /**
   * Starts a SELECT with no FROM: the values of its expressions, in one row. The callback gets no
   * tables. PostgreSQL would read an untyped value as text, so a value there is cast.
   *
   * @example
   * ```ts
   * db.select(() => ({ now: sql<Date>`now()`, one: val(1) })).toSQL()
   * // SELECT now() AS "now", $1::int4 AS "one"
   * // params: [1]
   * ```
   */
  select<R extends Record<string, ExpressionLike<unknown>>>(
    fields: () => R,
  ): SelectBuilder<NoColumns, WidenedFields<R>, D, Dia, never>
  select(fields: unknown): unknown {
    if (typeof fields !== "function") {
      throw new InvalidArgumentError(
        "db.select() takes a callback that returns the outputs; start with selectFrom() to read a table.",
      )
    }
    return this.#start({ from: undefined, aliases: undefined, sourceCount: 0 }).select(
      fields as () => Record<string, ExpressionLike<unknown>>,
    )
  }

  /**
   * Starts a SELECT from a random sample of a table's rows. PostgreSQL and SQL Server; SQL Server
   * samples pages (`method: "system"`) and takes a seed from 1. Conditions, also the ones a plugin
   * adds, filter the sample.
   *
   * @example
   * ```ts
   * db.tableSample("users", { method: "bernoulli", percent: 1, seed: 42 }).select("id").toSQL()
   * // SELECT "id" FROM "users" TABLESAMPLE BERNOULLI (1) REPEATABLE (42)
   * ```
   */
  tableSample<T extends keyof D & string>(
    table: T & Sampled<Dia>,
    sample: TableSampleOptions<Dia>,
  ): SelectBuilder<{ [K in TableAlias<T>]: SelectRow<D, T> }, NoColumns, D, Dia, FromOf<Source, T>>
  tableSample<T extends keyof D & string, A extends string>(
    table: T & Sampled<Dia>,
    sample: TableSampleOptions<Dia>,
    alias: A,
  ): SelectBuilder<{ [K in A]: SelectRow<D, T> }, NoColumns, D, Dia, FromOf<Source, T>>
  tableSample(table: string, sample: unknown, alias?: string): unknown {
    const ref = tableRefOf(table, alias)
    const from = Object.freeze({ ...ref, sample: checkTableSample(sample) })
    return this.#start({
      from,
      aliases: { head: ref.alias ?? ref.name, tail: undefined },
      sourceCount: 1,
    })
  }

  #start(
    source: Pick<State, "from" | "aliases" | "sourceCount">,
  ): SelectBuilder<NoColumns, NoColumns, D, Dia, never> {
    return new SelectBuilder(this.#ctx, {
      ...source,
      distinct: false,
      distinctOn: undefined,
      columns: undefined,
      joins: undefined,
      where: undefined,
      groupBy: undefined,
      having: undefined,
      orderBy: undefined,
      limit: undefined,
      withTies: false,
      offset: undefined,
      ctes: this.#ctes,
      outerCtes: this.#outer,
      setOps: undefined,
      lock: undefined,
      windows: undefined,
      flags: 0,
      softDeleteMode: undefined,
      crossTenantReason: undefined,
      label: undefined,
      options: undefined,
      reversed: false,
    })
  }

  #countRows(table: string, where: unknown): SelectNode {
    const rows = this.selectFrom(table as keyof D & string)
    return countRows((where === undefined ? rows : rows.where(where as never)).build())
  }

  /**
   * Counts the rows of a table, all of them or the ones a condition keeps. Plugins apply:
   * `softDelete` leaves deleted rows out.
   *
   * @example
   * ```ts
   * const active = await db.count("users", ({ users }) => users.active.eq(true))
   * // SELECT COUNT(*) AS "count" FROM "users" WHERE ("active" = $1)
   * // params: [true]
   * ```
   */
  async count<T extends keyof D & string>(
    table: T,
    where?: Predicate<{ [K in TableAlias<T>]: SelectRow<D, T> }>,
    options?: RunOptions,
  ): Promise<number> {
    return await runCount(this.#ctx, this.#countRows(table, where), options)
  }

  /**
   * Returns the SQL that `count()` runs for a table. It needs no driver.
   *
   * @example
   * ```ts
   * db.toCountSQL("users", ({ users }) => users.age.gte(18))
   * // SELECT COUNT(*) AS "count" FROM "users" WHERE ("age" >= $1)
   * // params: [18]
   * ```
   */
  toCountSQL<T extends keyof D & string>(
    table: T,
    where?: Predicate<{ [K in TableAlias<T>]: SelectRow<D, T> }>,
  ): CompiledQuery {
    return this.#ctx.compile(this.#countRows(table, where))
  }

  /**
   * Starts a query that has a recursive common table expression: the seed, then a step that
   * reads the CTE. On PostgreSQL `search` adds a column to order the rows by, and `cycle` stops at
   * a row that was seen before.
   *
   * @example
   * ```ts
   * db.withRecursive(
   *   "nums",
   *   db.selectFrom("users").select(({ users }) => ({ n: users.age })),
   *   (self) =>
   *     self.selectFrom("nums").select(({ nums }) => ({ n: nums.n.add(1) })).where(({ nums }) => nums.n.lt(10)),
   * )
   *   .selectFrom("nums")
   *   .select("n")
   *   .toSQL()
   * // WITH RECURSIVE "nums" AS (SELECT "age" AS "n" FROM "users" UNION ALL SELECT ("n" +
   * //   $1) AS "n" FROM "nums" WHERE ("n" < $2)) SELECT "n" FROM "nums"
   * // params: [1, 10]
   * ```
   */
  withRecursive<
    N extends string,
    R,
    R2,
    Ord extends string = never,
    Cycle extends string = never,
    Path extends string = never,
  >(
    name: N,
    seed: RowSource<R>,
    step: (root: QueryRoot<D & { [K in N]: R }, Dia, never>) => RowSource<R2> & StepMatch<R, R2>,
    options?: RecursiveOptions<NoInfer<R>, Ord, Cycle, Path>,
  ): QueryRoot<D & { [K in N]: RecursiveRow<R, Ord, Cycle, Path> }, Dia, Source> {
    const cte = recursiveCte(this.#ctx, this.#visible(), name, seed, step, options)
    return new QueryRoot<D & { [K in N]: RecursiveRow<R, Ord, Cycle, Path> }, Dia, Source>(
      this.#ctx,
      push(this.#ctes, cte),
      this.#outer,
    )
  }

  /**
   * Starts a query that has a common table expression. The query reads it by name.
   * `materialized` says whether it is computed on its own (PostgreSQL and SQLite), `columns`
   * prints its column list.
   *
   * @example
   * ```ts
   * db.with("authors", db.selectFrom("posts").select("userId"))
   *   .selectFrom("authors")
   *   .select("userId")
   *   .toSQL()
   * // WITH "authors" AS (SELECT "userId" FROM "posts") SELECT "userId" FROM "authors"
   *
   * db.with("ids", db.selectFrom("users").select("id"), { materialized: true, columns: ["id"] })
   *   .selectFrom("ids")
   *   .select("id")
   *   .toSQL()
   * // WITH "ids" ("id") AS MATERIALIZED (SELECT "id" FROM "users") SELECT "id" FROM "ids"
   * ```
   */
  with<N extends string, R>(
    name: N,
    query: RowSource<R>,
    options?: WithOptions<R>,
  ): QueryRoot<D & { [K in N]: R }, Dia, Source> {
    const cte = withCte(name, query.build(), options)
    return new QueryRoot<D & { [K in N]: R }, Dia, Source>(
      this.#ctx,
      push(this.#ctes, cte),
      this.#outer,
    )
  }
}

export function queryRoot<D, Dia extends SQLDialect = SQLDialect>(
  ctx: QueryContext,
): QueryRoot<D, Dia> {
  return new QueryRoot<D, Dia>(ctx)
}
