import type { GraphTableNode } from "../ast/graph-nodes.ts"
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
  TableRefNode,
  TemporalClause,
  ValuesClauseNode,
} from "../ast/nodes.ts"
import { QueryFlags } from "../ast/nodes.ts"
import { unwrapPredicate } from "../ast/typed-expression.ts"
import type { CompiledQueryFn } from "../builder/compiled.ts"
import { ExplainBuilder } from "../builder/explain.ts"
import { compiledFor } from "../builder/runners.ts"
import type { Supports } from "../dialect/features.ts"
import type { OneOptions } from "../driver/execute.ts"
import {
  listenerFor,
  resultTransformer,
  runFirst,
  runOne,
  runQuery,
  runStream,
  MissingDriverError,
} from "../driver/execute.ts"
import {
  EmptyQueryError,
  ConflictingClausesError,
  InvalidQueryError,
  InvalidArgumentError,
} from "../errors.ts"
import { deriveResultContext } from "../plugin/result-context.ts"
import type { Problem } from "../schema/schema-types.ts"
import type { SelectRow } from "../schema/types.ts"
import type { CompiledQuery, JoinType, SetOperator, SQLDialect } from "../types.ts"
import { checkFrame, nonNegativeInteger } from "../utils/integer.ts"
import { parseTableRef } from "../utils/table-ref.ts"
import type { QueryContext } from "./context.ts"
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
import type { Gate } from "./gate.ts"
import type {
  AllColumns,
  AmbiguousName,
  Merge,
  NullRow,
  NullScope,
  Tables,
  TypeOfColumn,
  ColumnName,
  Unambiguous,
} from "./scope.ts"
import { tableProxies, unqualify } from "./scope.ts"

type NoColumns = Record<never, never>

/** The alias a table is known by in a query: `audit.logs` is `logs`. */
export type TableAlias<T extends string> = T extends `${string}.${infer N}` ? N : T

type Fresh<S, T extends string> =
  TableAlias<T> extends keyof S ? Problem<"already in this query: pass an alias"> : unknown

type Joined<S, A extends string, R> = Merge<S, { [K in A]: R }>

type Predicate<S> =
  | ((tables: Tables<S>) => ExpressionLike<boolean | null>)
  | ExpressionLike<boolean | null>

type Ordering = OrderTerm<unknown> | ExpressionLike<unknown>

type FieldTypes<R> = {
  [K in keyof R]: R[K] extends { readonly __type: infer T } ? T : never
}

type AliasedFields<A extends readonly Aliased<unknown, string>[]> = {
  [I in A[number] as I["alias"]]: I["__type"]
}

type SetOpMatch<O, R> = [O] extends [R]
  ? [R] extends [O]
    ? unknown
    : Problem<"set operation: the two queries select different columns">
  : Problem<"set operation: the two queries select different columns">

type NoDuplicateColumns<S, Self> = [AmbiguousName<S>] extends [never]
  ? Self
  : `selectAll() would return the column "${AmbiguousName<S> & string}" more than once: use selectAll("<table>") or name the columns`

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

export class DerivedTable<A extends string, R> {
  declare readonly __row: R
  readonly alias: A
  readonly node: SubqueryNode | ValuesClauseNode

  constructor(alias: A, source: SelectNode | ValuesClauseNode) {
    this.alias = alias
    this.node =
      source.type === "select"
        ? Object.freeze({ type: "subquery", query: source, alias })
        : Object.freeze(source)
  }
}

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
  for (let c = chain; c !== undefined; c = c.tail) out.push(c.head)
  return out.reverse()
}

interface State {
  readonly from: TableRefNode | SubqueryNode | ValuesClauseNode | GraphTableNode
  readonly aliases: Chain<string>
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
  readonly offset: ExpressionNode | undefined
  readonly ctes: Chain<CTENode> | undefined
  readonly setOps: Chain<{ op: SetOperator; query: SelectNode }> | undefined
  readonly lock: LockClause | undefined
  readonly windows: Chain<NamedWindow> | undefined
  readonly flags: number
  readonly softDeleteMode: SoftDeleteMode | undefined
  /** A `before` page runs in reverse order; its rows are turned back to the order of an `after` page. */
  readonly reversed: boolean
}

function attachSetOp(query: SelectNode, next: { op: SetOperator; query: SelectNode }): SelectNode {
  const setOp: SetOperation = query.setOp
    ? { op: next.op, query: next.query, left: query.setOp }
    : { op: next.op, query: next.query }
  return { ...query, setOp }
}

function literal(value: number): ExpressionNode {
  return { type: "literal", value }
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

export class SelectBuilder<S, O, D, Dia extends SQLDialect = SQLDialect> implements RowSource<O> {
  declare readonly __row: O
  readonly #ctx: QueryContext
  readonly #state: State
  #built: SelectNode | undefined

  /** @internal use `QueryRoot.selectFrom()` */
  constructor(ctx: QueryContext, state: State) {
    this.#ctx = ctx
    this.#state = state
  }

  #next<S2 = S, O2 = O, D2 = D>(patch: Partial<State>): SelectBuilder<S2, O2, D2, Dia> {
    return new SelectBuilder<S2, O2, D2, Dia>(this.#ctx, { ...this.#state, ...patch })
  }

  #tables(extra?: string): () => unknown {
    return () => {
      const aliases = toArray(this.#state.aliases)
      if (extra !== undefined) aliases.push(extra)
      return tableProxies(aliases)
    }
  }

  select<R extends Record<string, ExpressionLike<unknown>>>(
    fields: (tables: Tables<S>) => R,
  ): SelectBuilder<S, Merge<O, FieldTypes<R>>, D, Dia>
  select<R extends Record<string, ExpressionLike<unknown>>>(
    fields: R,
  ): SelectBuilder<S, Merge<O, FieldTypes<R>>, D, Dia>
  select<A extends Aliased<unknown, string>[]>(
    ...items: A
  ): SelectBuilder<S, Merge<O, AliasedFields<A>>, D, Dia>
  select<K extends ColumnName<S>>(
    ...names: (K & Unambiguous<S, NoColumns, K>)[]
  ): SelectBuilder<S, Merge<O, { [P in K]: TypeOfColumn<S, P> }>, D, Dia>
  select(...args: unknown[]): unknown {
    if (args.length === 0)
      throw new EmptyQueryError(".select() requires at least one column or expression.")
    const first = args[0]
    const added: ExpressionNode[] = []
    if (typeof first === "function") {
      const fields = first(this.#tables()())
      this.#addFields(fields, added)
    } else if (typeof first === "string") {
      for (const name of args) added.push(Object.freeze(nameNode(name as string)))
    } else if (first instanceof Aliased) {
      for (const item of args as Aliased<unknown, string>[]) {
        added.push(withAlias(item.node, item.alias))
      }
    } else {
      this.#addFields(first, added)
    }
    let columns = this.#state.columns
    for (const node of added) columns = push(columns, node)
    return this.#next({ columns })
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

  selectAll(
    this: NoDuplicateColumns<S, SelectBuilder<S, O, D, Dia>>,
  ): SelectBuilder<S, Merge<O, AllColumns<S>>, D, Dia>
  selectAll<A extends keyof S & string>(table: A): SelectBuilder<S, Merge<O, S[A]>, D, Dia>
  selectAll(this: unknown, table?: string): unknown {
    const self = this as SelectBuilder<S, O, D, Dia>
    const node: ExpressionNode = Object.freeze({ type: "star", table })
    return self.#next({ columns: push(self.#state.columns, node) })
  }

  includeDeleted(): SelectBuilder<S, O, D, Dia> {
    return this.#next({ softDeleteMode: "include" })
  }

  onlyDeleted(): SelectBuilder<S, O, D, Dia> {
    return this.#next({ softDeleteMode: "only" })
  }

  crossTenant(_opts: { reason: string }): SelectBuilder<S, O, D, Dia> {
    return this.#next({ flags: this.#state.flags | QueryFlags.CrossTenantOptOut })
  }

  distinct(): SelectBuilder<S, O, D, Dia> {
    return this.#next({ distinct: true })
  }

  distinctOn<C extends ColumnName<S> | (keyof O & string)>(
    ...names: (C & Unambiguous<S, O, C>)[]
  ): SelectBuilder<S, O, D, Dia>
  distinctOn(
    by: (tables: Tables<S>) => ExpressionLike<unknown> | ExpressionLike<unknown>[],
  ): SelectBuilder<S, O, D, Dia>
  distinctOn(...args: unknown[]): unknown {
    const nodes =
      typeof args[0] === "function"
        ? expressionsOf((args[0] as (t: unknown) => unknown)(this.#tables()()), "distinctOn")
        : args.map((n) => Object.freeze(nameNode(n as string)))
    return this.#next({ distinct: true, distinctOn: nodes })
  }

  where(predicate: Predicate<S>): SelectBuilder<S, O, D, Dia> {
    const node = predicateNode(predicate, ".where", this.#tables())
    const current = this.#state.where
    return this.#next({
      where: current
        ? Object.freeze({ type: "binary_op", op: "AND", left: current, right: node })
        : node,
    })
  }

  orWhere(predicate: Predicate<S>): SelectBuilder<S, O, D, Dia> {
    const node = predicateNode(predicate, ".orWhere", this.#tables())
    const current = this.#state.where
    return this.#next({
      where: current
        ? Object.freeze({ type: "binary_op", op: "OR", left: current, right: node })
        : node,
    })
  }

  having(predicate: Predicate<S>): SelectBuilder<S, O, D, Dia> {
    const node = predicateNode(predicate, ".having", this.#tables())
    const current = this.#state.having
    return this.#next({
      having: current
        ? Object.freeze({ type: "binary_op", op: "AND", left: current, right: node })
        : node,
    })
  }

  groupBy<C extends ColumnName<S> | (keyof O & string)>(
    ...names: (C & Unambiguous<S, O, C>)[]
  ): SelectBuilder<S, O, D, Dia>
  groupBy(
    by: (tables: Tables<S>) => ExpressionLike<unknown> | ExpressionLike<unknown>[],
  ): SelectBuilder<S, O, D, Dia>
  groupBy(...args: unknown[]): unknown {
    const nodes =
      typeof args[0] === "function"
        ? expressionsOf((args[0] as (t: unknown) => unknown)(this.#tables()()), "groupBy")
        : args.map((n) => Object.freeze(nameNode(n as string)))
    let groupBy = this.#state.groupBy
    for (const node of nodes) groupBy = push(groupBy, node)
    return this.#next({ groupBy })
  }

  orderBy<C extends ColumnName<S> | (keyof O & string)>(
    column: C & Unambiguous<S, O, C>,
    direction?: "ASC" | "DESC",
    nulls?: "FIRST" | "LAST",
  ): SelectBuilder<S, O, D, Dia>
  orderBy(
    by: (tables: Tables<S>) => Ordering | Ordering[],
    direction?: "ASC" | "DESC",
    nulls?: "FIRST" | "LAST",
  ): SelectBuilder<S, O, D, Dia>
  orderBy(by: unknown, direction: "ASC" | "DESC" = "ASC", nulls?: "FIRST" | "LAST"): unknown {
    if (typeof by === "string") assertOrderColumn(by)
    const terms =
      typeof by === "function"
        ? orderingsOf(by(this.#tables()()), direction, nulls)
        : [orderNode(new OrderTerm(nameNode(by as string), direction, nulls))]
    let orderBy = this.#state.orderBy
    for (const term of terms) orderBy = push(orderBy, term)
    return this.#next({ orderBy })
  }

  limit(n: number): SelectBuilder<S, O, D, Dia> {
    return this.#next({ limit: Object.freeze(literal(nonNegativeInteger(n, ".limit()"))) })
  }

  offset(n: number): SelectBuilder<S, O, D, Dia> {
    return this.#next({ offset: Object.freeze(literal(nonNegativeInteger(n, ".offset()"))) })
  }

  forSystemTime(clause: TemporalClause): SelectBuilder<S, O, D, Dia> {
    const from = this.#state.from
    if (from.type !== "table_ref") {
      throw new InvalidQueryError("forSystemTime() applies to a table source")
    }
    return this.#next({ from: Object.freeze({ ...from, temporal: clause }) })
  }

  lock(options: {
    mode: "update" | "share" | "no_key_update" | "key_share"
    skipLocked?: boolean
    noWait?: boolean
    of?: (keyof S & string)[]
  }): SelectBuilder<S, O, D, Dia> {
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

  with<N extends string, R>(
    name: N,
    query: RowSource<R>,
    options?: { recursive?: boolean },
  ): SelectBuilder<S, O, D & { [K in N]: R }, Dia> {
    const cte: CTENode = { name, query: query.build(), recursive: options?.recursive === true }
    return this.#next({ ctes: push(this.#state.ctes, cte) })
  }

  window(
    name: string,
    spec: WindowSpec | ((tables: Tables<S>) => WindowSpec),
    options?: { from?: string },
  ): SelectBuilder<S, O, D, Dia> {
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

  union<R>(query: RowSource<R> & SetOpMatch<O, R>): SelectBuilder<S, O, D, Dia> {
    return this.#setOp("UNION", query)
  }

  unionAll<R>(query: RowSource<R> & SetOpMatch<O, R>): SelectBuilder<S, O, D, Dia> {
    return this.#setOp("UNION ALL", query)
  }

  intersect<R>(query: RowSource<R> & SetOpMatch<O, R>): SelectBuilder<S, O, D, Dia> {
    return this.#setOp("INTERSECT", query)
  }

  intersectAll<R>(
    this: Gate<Dia, Supports<Dia, "INTERSECT_ALL">, "INTERSECT ALL">,
    query: RowSource<R> & SetOpMatch<O, R>,
  ): SelectBuilder<S, O, D, Dia>
  intersectAll(this: unknown, query: RowSource<unknown>): unknown {
    return (this as SelectBuilder<S, O, D, Dia>).#setOp("INTERSECT ALL", query)
  }

  except<R>(query: RowSource<R> & SetOpMatch<O, R>): SelectBuilder<S, O, D, Dia> {
    return this.#setOp("EXCEPT", query)
  }

  exceptAll<R>(
    this: Gate<Dia, Supports<Dia, "EXCEPT_ALL">, "EXCEPT ALL">,
    query: RowSource<R> & SetOpMatch<O, R>,
  ): SelectBuilder<S, O, D, Dia>
  exceptAll(this: unknown, query: RowSource<unknown>): unknown {
    return (this as SelectBuilder<S, O, D, Dia>).#setOp("EXCEPT ALL", query)
  }

  #setOp(op: SetOperator, query: RowSource<unknown>): SelectBuilder<S, O, D, Dia> {
    return this.#next({ setOps: push(this.#state.setOps, { op, query: query.build() }) })
  }

  innerJoin<T extends keyof D & string>(
    table: T & Fresh<S, T>,
    on: (
      tables: Tables<Joined<S, TableAlias<T>, SelectRow<D, T>>>,
    ) => ExpressionLike<boolean | null>,
  ): SelectBuilder<Joined<S, TableAlias<T>, SelectRow<D, T>>, O, D, Dia>
  innerJoin<T extends keyof D & string, A extends string>(
    table: T,
    alias: Exclude<A, keyof S>,
    on: (tables: Tables<Joined<S, A, SelectRow<D, T>>>) => ExpressionLike<boolean | null>,
  ): SelectBuilder<Joined<S, A, SelectRow<D, T>>, O, D, Dia>
  innerJoin<A extends string, R>(
    source: DerivedTable<Exclude<A, keyof S>, R>,
    on: (tables: Tables<Joined<S, A, R>>) => ExpressionLike<boolean | null>,
  ): SelectBuilder<Joined<S, A, R>, O, D, Dia>
  innerJoin(...args: unknown[]): unknown {
    return this.#join("INNER", args)
  }

  leftJoin<T extends keyof D & string>(
    table: T & Fresh<S, T>,
    on: (
      tables: Tables<Joined<S, TableAlias<T>, SelectRow<D, T>>>,
    ) => ExpressionLike<boolean | null>,
  ): SelectBuilder<Joined<S, TableAlias<T>, NullRow<SelectRow<D, T>>>, O, D, Dia>
  leftJoin<T extends keyof D & string, A extends string>(
    table: T,
    alias: Exclude<A, keyof S>,
    on: (tables: Tables<Joined<S, A, SelectRow<D, T>>>) => ExpressionLike<boolean | null>,
  ): SelectBuilder<Joined<S, A, NullRow<SelectRow<D, T>>>, O, D, Dia>
  leftJoin<A extends string, R>(
    source: DerivedTable<Exclude<A, keyof S>, R>,
    on: (tables: Tables<Joined<S, A, R>>) => ExpressionLike<boolean | null>,
  ): SelectBuilder<Joined<S, A, NullRow<R>>, O, D, Dia>
  leftJoin(...args: unknown[]): unknown {
    return this.#join("LEFT", args)
  }

  rightJoin<T extends keyof D & string>(
    table: T & Fresh<S, T>,
    on: (
      tables: Tables<Joined<S, TableAlias<T>, SelectRow<D, T>>>,
    ) => ExpressionLike<boolean | null>,
  ): SelectBuilder<Joined<NullScope<S>, TableAlias<T>, SelectRow<D, T>>, O, D, Dia>
  rightJoin<T extends keyof D & string, A extends string>(
    table: T,
    alias: Exclude<A, keyof S>,
    on: (tables: Tables<Joined<S, A, SelectRow<D, T>>>) => ExpressionLike<boolean | null>,
  ): SelectBuilder<Joined<NullScope<S>, A, SelectRow<D, T>>, O, D, Dia>
  rightJoin<A extends string, R>(
    source: DerivedTable<Exclude<A, keyof S>, R>,
    on: (tables: Tables<Joined<S, A, R>>) => ExpressionLike<boolean | null>,
  ): SelectBuilder<Joined<NullScope<S>, A, R>, O, D, Dia>
  rightJoin(...args: unknown[]): unknown {
    return this.#join("RIGHT", args)
  }

  fullJoin<T extends keyof D & string>(
    table: T & Fresh<S, T>,
    on: (
      tables: Tables<Joined<S, TableAlias<T>, SelectRow<D, T>>>,
    ) => ExpressionLike<boolean | null>,
  ): SelectBuilder<Joined<NullScope<S>, TableAlias<T>, NullRow<SelectRow<D, T>>>, O, D, Dia>
  fullJoin<T extends keyof D & string, A extends string>(
    table: T,
    alias: Exclude<A, keyof S>,
    on: (tables: Tables<Joined<S, A, SelectRow<D, T>>>) => ExpressionLike<boolean | null>,
  ): SelectBuilder<Joined<NullScope<S>, A, NullRow<SelectRow<D, T>>>, O, D, Dia>
  fullJoin<A extends string, R>(
    source: DerivedTable<Exclude<A, keyof S>, R>,
    on: (tables: Tables<Joined<S, A, R>>) => ExpressionLike<boolean | null>,
  ): SelectBuilder<Joined<NullScope<S>, A, NullRow<R>>, O, D, Dia>
  fullJoin(...args: unknown[]): unknown {
    return this.#join("FULL", args)
  }

  crossJoin<T extends keyof D & string>(
    table: T & Fresh<S, T>,
  ): SelectBuilder<Joined<S, TableAlias<T>, SelectRow<D, T>>, O, D, Dia>
  crossJoin<T extends keyof D & string, A extends string>(
    table: T,
    alias: Exclude<A, keyof S>,
  ): SelectBuilder<Joined<S, A, SelectRow<D, T>>, O, D, Dia>
  crossJoin<A extends string, R>(
    source: DerivedTable<Exclude<A, keyof S>, R>,
  ): SelectBuilder<Joined<S, A, R>, O, D, Dia>
  crossJoin(...args: unknown[]): unknown {
    return this.#join("CROSS", args)
  }

  innerJoinLateral<A extends string, R>(
    source: (tables: Tables<S>) => DerivedTable<Exclude<A, keyof S>, R>,
    on: (tables: Tables<Joined<S, A, R>>) => ExpressionLike<boolean | null>,
  ): SelectBuilder<Joined<S, A, R>, O, D, Dia> {
    return this.#join("INNER", [source, on], true) as SelectBuilder<Joined<S, A, R>, O, D, Dia>
  }

  leftJoinLateral<A extends string, R>(
    source: (tables: Tables<S>) => DerivedTable<Exclude<A, keyof S>, R>,
    on: (tables: Tables<Joined<S, A, R>>) => ExpressionLike<boolean | null>,
  ): SelectBuilder<Joined<S, A, NullRow<R>>, O, D, Dia> {
    return this.#join("LEFT", [source, on], true) as SelectBuilder<
      Joined<S, A, NullRow<R>>,
      O,
      D,
      Dia
    >
  }

  crossJoinLateral<A extends string, R>(
    source: (tables: Tables<S>) => DerivedTable<Exclude<A, keyof S>, R>,
  ): SelectBuilder<Joined<S, A, R>, O, D, Dia> {
    return this.#join("CROSS", [source], true) as SelectBuilder<Joined<S, A, R>, O, D, Dia>
  }

  #join(type: JoinType, args: unknown[], lateral = false): SelectBuilder<unknown, O, D, Dia> {
    const [first, second, third] = args
    let table: TableRefNode | SubqueryNode | ValuesClauseNode
    let alias: string
    let on: unknown
    if (typeof first === "function") {
      const source = first(this.#tables()())
      if (!(source instanceof DerivedTable)) {
        throw new InvalidArgumentError(
          "A lateral join callback must return a query named with .as().",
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
      const ref = parseTableRef(first as string, given)
      table = Object.freeze(ref)
      alias = ref.alias ?? ref.name
    }
    if (toArray(this.#state.aliases).includes(alias)) {
      throw new ConflictingClausesError(
        `"${alias}" is already in this query. Join the same table twice under another name: .${type.toLowerCase()}Join("table", "other", ...).`,
      )
    }
    const onNode =
      type === "CROSS"
        ? undefined
        : predicateNode(on, `.${type.toLowerCase()}Join`, this.#tables(alias))
    const join: JoinNode = Object.freeze({
      type: "join",
      joinType: type,
      table,
      ...(onNode ? { on: onNode } : {}),
      ...(lateral ? { lateral: true } : {}),
    })
    return this.#next<unknown, O, D>({
      joins: push(this.#state.joins, join),
      aliases: push(this.#state.aliases, alias),
      sourceCount: this.#state.sourceCount + 1,
    })
  }

  $if<O2>(
    condition: boolean,
    apply: (query: SelectBuilder<S, O, D, Dia>) => SelectBuilder<S, O2, D, Dia>,
  ): SelectBuilder<S, IfRow<O, O2>, D, Dia> {
    return (condition ? apply(this) : this) as unknown as SelectBuilder<S, IfRow<O, O2>, D, Dia>
  }

  /**
   * Keyset pagination on the ordering keys: the page after (or before) the last row seen. Several
   * keys expand to `a > ? OR (a = ? AND b > ?)`, which every dialect accepts.
   */
  cursor<const K extends Ordering | readonly Ordering[]>(
    by: (tables: Tables<S>) => K,
    page: { after?: CursorValue<K>; before?: CursorValue<K>; limit: number },
  ): SelectBuilder<S, O, D, Dia> {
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
    let next = this.#next({}) as SelectBuilder<S, O, D, Dia>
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
    return next.limit(page.limit).#next({ reversed: backward })
  }

  withRecursive<N extends string, R, R2>(
    name: N,
    seed: RowSource<R>,
    step: (root: QueryRoot<D & { [K in N]: R }, Dia>) => RowSource<R2> & StepMatch<R, R2>,
    options?: { distinct?: boolean },
  ): SelectBuilder<S, O, D & { [K in N]: R }, Dia> {
    const cte = recursiveCte(this.#ctx, name, seed, step, options)
    return this.#next<S, O, D & { [K in N]: R }>({ ctes: push(this.#state.ctes, cte) })
  }

  clearWhere(): SelectBuilder<S, O, D, Dia> {
    return this.#next({ where: undefined })
  }

  clearOrderBy(): SelectBuilder<S, O, D, Dia> {
    return this.#next({ orderBy: undefined })
  }

  clearLimit(): SelectBuilder<S, O, D, Dia> {
    return this.#next({ limit: undefined })
  }

  clearOffset(): SelectBuilder<S, O, D, Dia> {
    return this.#next({ offset: undefined })
  }

  clearGroupBy(): SelectBuilder<S, O, D, Dia> {
    return this.#next({ groupBy: undefined })
  }

  clearHaving(): SelectBuilder<S, O, D, Dia> {
    return this.#next({ having: undefined })
  }

  clearSelect(): SelectBuilder<S, NoColumns, D, Dia> {
    return this.#next<S, NoColumns, D>({ columns: undefined })
  }

  $call<R>(fn: (query: SelectBuilder<S, O, D, Dia>) => R): R {
    return fn(this)
  }

  as<A extends string>(alias: A): DerivedTable<A, O> {
    return new DerivedTable<A, O>(alias, this.build())
  }

  build(): SelectNode {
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
    if (st.offset) node.offset = st.offset
    if (st.lock) node.lock = st.lock
    if (st.windows) node.windows = toArray(st.windows)
    if (st.flags !== 0) node.flags = st.flags
    if (st.softDeleteMode) node.softDeleteMode = st.softDeleteMode
    let compound: SelectNode = node
    for (const next of toArray(st.setOps)) compound = attachSetOp(compound, next)
    if (compound.setOp) node.setOp = compound.setOp
    const finished = st.sourceCount === 1 ? unqualify(node, toArray(st.aliases)[0]!) : node
    this.#built = deepFreeze(finished)
    return this.#built
  }

  toSQL(): CompiledQuery {
    return this.#ctx.compile(this.build())
  }

  async many(options?: { signal?: AbortSignal }): Promise<O[]> {
    const exec = this.#executor()
    const ast = this.build()
    const rows = await runQuery(
      exec.driver(),
      this.#ctx.compile(ast),
      resultTransformer(exec, deriveResultContext(ast)),
      options,
      listenerFor(exec),
    )
    return (this.#state.reversed ? rows.toReversed() : rows) as unknown as O[]
  }

  async one(options?: OneOptions): Promise<O> {
    const exec = this.#executor()
    const ast = this.build()
    const row = await runOne(
      exec.driver(),
      this.#ctx.compile(ast),
      resultTransformer(exec, deriveResultContext(ast)),
      options,
      listenerFor(exec),
    )
    return row as unknown as O
  }

  async first(options?: { signal?: AbortSignal }): Promise<O | null> {
    if (this.#state.reversed) return ((await this.many(options)).at(0) ?? null) as O | null
    const exec = this.#executor()
    const ast = this.build()
    const row = await runFirst(
      exec.driver(),
      this.#ctx.compile(ast),
      resultTransformer(exec, deriveResultContext(ast)),
      options,
      listenerFor(exec),
    )
    return row as unknown as O | null
  }

  async *stream(options?: { signal?: AbortSignal }): AsyncIterable<O> {
    const exec = this.#executor()
    const ast = this.build()
    if (this.#state.reversed) {
      for (const row of (await this.many(options)) as O[]) yield row
      return
    }
    for await (const row of runStream(
      exec.driver(),
      this.#ctx.compile(ast),
      resultTransformer(exec, deriveResultContext(ast)),
      options,
      listenerFor(exec),
    )) {
      yield row as unknown as O
    }
  }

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

  toCompiled<P extends Record<string, unknown> = Record<string, unknown>>(): CompiledQueryFn<P, O> {
    return compiledFor<P, O>(
      this.build(),
      "queryRoot()",
      this.#ctx.dialect.createPrinter(),
      this.#ctx.compile,
      this.#ctx.executor,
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
  name: N,
  seed: RowSource<R>,
  step: (root: QueryRoot<D & { [K in N]: R }, Dia>) => RowSource<R2> & StepMatch<R, R2>,
  options: { distinct?: boolean } | undefined,
): CTENode {
  const inner = step(new QueryRoot<D & { [K in N]: R }, Dia>(ctx))
  const query = attachSetOp(seed.build(), {
    op: options?.distinct === true ? "UNION" : "UNION ALL",
    query: inner.build(),
  })
  return { name, query: deepFreeze(query), recursive: true }
}

export class QueryRoot<D, Dia extends SQLDialect = SQLDialect> {
  readonly #ctx: QueryContext
  readonly #ctes: Chain<CTENode> | undefined

  constructor(ctx: QueryContext, ctes?: Chain<CTENode>) {
    this.#ctx = ctx
    this.#ctes = ctes
  }

  selectFrom<T extends keyof D & string>(
    table: T,
  ): SelectBuilder<{ [K in TableAlias<T>]: SelectRow<D, T> }, NoColumns, D, Dia>
  selectFrom<T extends keyof D & string, A extends string>(
    table: T,
    alias: A,
  ): SelectBuilder<{ [K in A]: SelectRow<D, T> }, NoColumns, D, Dia>
  selectFrom<A extends string, R>(
    source: DerivedTable<A, R> | GraphSource<A, R>,
  ): SelectBuilder<{ [K in A]: R }, NoColumns, D, Dia>
  selectFrom(
    table: string | DerivedTable<string, unknown> | GraphSource<string, unknown>,
    alias?: string,
  ): unknown {
    let from: State["from"]
    let name: string
    if (typeof table === "string") {
      const ref = parseTableRef(table, alias)
      from = Object.freeze(ref)
      name = ref.alias ?? ref.name
    } else if (table instanceof DerivedTable || table instanceof GraphSource) {
      from = table.node
      name = table.alias
    } else {
      throw new InvalidArgumentError("selectFrom() takes a table name or a query named with .as().")
    }
    return new SelectBuilder(this.#ctx, {
      from,
      aliases: { head: name, tail: undefined },
      sourceCount: 1,
      distinct: false,
      distinctOn: undefined,
      columns: undefined,
      joins: undefined,
      where: undefined,
      groupBy: undefined,
      having: undefined,
      orderBy: undefined,
      limit: undefined,
      offset: undefined,
      ctes: this.#ctes,
      setOps: undefined,
      lock: undefined,
      windows: undefined,
      flags: 0,
      softDeleteMode: undefined,
      reversed: false,
    })
  }

  withRecursive<N extends string, R, R2>(
    name: N,
    seed: RowSource<R>,
    step: (root: QueryRoot<D & { [K in N]: R }, Dia>) => RowSource<R2> & StepMatch<R, R2>,
    options?: { distinct?: boolean },
  ): QueryRoot<D & { [K in N]: R }, Dia> {
    const cte = recursiveCte(this.#ctx, name, seed, step, options)
    return new QueryRoot<D & { [K in N]: R }, Dia>(this.#ctx, push(this.#ctes, cte))
  }

  with<N extends string, R>(
    name: N,
    query: RowSource<R>,
    options?: { recursive?: boolean },
  ): QueryRoot<D & { [K in N]: R }, Dia> {
    const cte: CTENode = { name, query: query.build(), recursive: options?.recursive === true }
    return new QueryRoot<D & { [K in N]: R }, Dia>(this.#ctx, push(this.#ctes, cte))
  }
}

export function queryRoot<D, Dia extends SQLDialect = SQLDialect>(
  ctx: QueryContext,
): QueryRoot<D, Dia> {
  return new QueryRoot<D, Dia>(ctx)
}
