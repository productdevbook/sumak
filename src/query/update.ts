import type {
  CTENode,
  ExpressionNode,
  JoinNode,
  OrderByNode,
  SoftDeleteMode,
  TableRefNode,
  UpdateNode,
} from "../ast/nodes.ts"
import { unwrapPredicate } from "../ast/typed-expression.ts"
import type { CompiledQueryFn } from "../builder/compiled.ts"
import type { ExplainBuilder } from "../builder/explain.ts"
import type { Supports } from "../dialect/features.ts"
import type { ExecuteResult } from "../driver/types.ts"
import type { SelectRow } from "../schema/types.ts"
import type { CompiledQuery, SQLDialect } from "../types.ts"
import { parseTableRef } from "../utils/table-ref.ts"
import type { Aliased, ExpressionLike, RowSource } from "./expression.ts"
import { OrderTerm, isExpressionLike, orderNode } from "./expression.ts"
import type { AnyOf, Gate, In, Needs } from "./gate.ts"
import type { Merge, NullRow, Tables, TypeOfColumn, UniqueName } from "./scope.ts"
import { tableProxies } from "./scope.ts"
import type { TableAlias } from "./select.ts"
import type {
  AliasedFields,
  Base,
  FieldTypes,
  NoReturning,
  Predicate,
  Returned,
  UpdateRow,
  WriteContext,
} from "./write.ts"
import {
  Runner,
  and,
  assignments,
  deepFreeze,
  fieldNodes,
  joinOf,
  mergeAssignments,
  predicateOf,
  starNode,
  stripAlias,
  unqualifyStatement,
} from "./write.ts"

type Row<DB, T extends keyof DB & string> = SelectRow<DB, T>

type Joined<S, A extends string, R> = Merge<S, { [K in A]: R }>

type CanReturn<D extends SQLDialect> = AnyOf<Supports<D, "RETURNING_UPDATE">, In<D, "mssql">>

type Ordering = OrderTerm<unknown> | ExpressionLike<unknown>

type JoinGate<D extends SQLDialect, HasFrom extends boolean> = true extends In<D, "mysql"> | HasFrom
  ? unknown
  : { readonly [K in `UPDATE ... JOIN on ${D} needs .from(table) first`]: never }

export interface UpdateState {
  readonly table: TableRefNode
  readonly alias: string
  readonly aliases: readonly string[]
  readonly set: readonly { column: string; value: ExpressionNode }[]
  readonly where: ExpressionNode | undefined
  readonly from: TableRefNode | undefined
  readonly joins: readonly JoinNode[]
  readonly orderBy: readonly OrderByNode[]
  readonly limit: ExpressionNode | undefined
  readonly returning: readonly ExpressionNode[]
  readonly ctes: readonly CTENode[]
  readonly softDeleteMode: SoftDeleteMode | undefined
  readonly allRows: boolean
}

function orderingsOf(
  result: unknown,
  direction: "ASC" | "DESC",
  nulls?: "FIRST" | "LAST",
): OrderByNode[] {
  const list: unknown[] = Array.isArray(result) ? result : [result]
  return list.map((item): OrderByNode => {
    if (item instanceof OrderTerm) return orderNode(item)
    if (!isExpressionLike(item)) {
      throw new TypeError(
        `orderBy() callback must return an expression, asc()/desc() or an array of them; got ${item === undefined ? "undefined: is a return missing?" : typeof item}.`,
      )
    }
    return Object.freeze({ expr: item.node, direction, nulls })
  })
}

export class UpdateBuilder<
  DB,
  T extends keyof DB & string,
  S,
  Dia extends SQLDialect,
  O = NoReturning,
  HasFrom extends boolean = false,
> {
  readonly #ctx: WriteContext
  readonly #state: UpdateState
  #built: UpdateNode | undefined

  /** @internal use `WriteRoot.update()` */
  constructor(ctx: WriteContext, state: UpdateState) {
    this.#ctx = ctx
    this.#state = state
  }

  #next<S2 = S, O2 = O, F2 extends boolean = HasFrom>(
    patch: Partial<UpdateState>,
  ): UpdateBuilder<DB, T, S2, Dia, O2, F2> {
    return new UpdateBuilder<DB, T, S2, Dia, O2, F2>(this.#ctx, { ...this.#state, ...patch })
  }

  #tables(extra?: string): () => unknown {
    return () =>
      tableProxies(extra === undefined ? this.#state.aliases : [...this.#state.aliases, extra])
  }

  set(
    values: UpdateRow<DB[T]> | ((tables: Tables<S>) => UpdateRow<DB[T]>),
  ): UpdateBuilder<DB, T, S, Dia, O, HasFrom> {
    const added = assignments(values, this.#tables(), ".set")
    return this.#next({ set: mergeAssignments(this.#state.set, added) })
  }

  where(predicate: Predicate<S>): UpdateBuilder<DB, T, S, Dia, O, HasFrom> {
    const node = predicateOf(predicate, ".where", this.#tables(), unwrapPredicate)
    return this.#next({ where: and(this.#state.where, "AND", node) })
  }

  allRows(): UpdateBuilder<DB, T, S, Dia, O, HasFrom> {
    return this.#next({ allRows: true })
  }

  includeDeleted(): UpdateBuilder<DB, T, S, Dia, O, HasFrom> {
    return this.#next({ softDeleteMode: "include" })
  }

  onlyDeleted(): UpdateBuilder<DB, T, S, Dia, O, HasFrom> {
    return this.#next({ softDeleteMode: "only" })
  }

  from<N extends keyof DB & string>(
    this: Gate<Dia, In<Dia, "pg" | "sqlite" | "mssql">, "UPDATE ... FROM">,
    table: N,
  ): UpdateBuilder<DB, T, Joined<S, TableAlias<N>, Row<DB, N>>, Dia, O, true>
  from<N extends keyof DB & string, A extends string>(
    this: Gate<Dia, In<Dia, "pg" | "sqlite" | "mssql">, "UPDATE ... FROM">,
    table: N,
    alias: Exclude<A, keyof S>,
  ): UpdateBuilder<DB, T, Joined<S, A, Row<DB, N>>, Dia, O, true>
  from(this: unknown, table: string, alias?: string): unknown {
    const self = this as UpdateBuilder<DB, T, S, Dia, O, HasFrom>
    if (self.#state.from) {
      throw new Error("UPDATE ... FROM takes one table: join the others with .innerJoin().")
    }
    const ref = parseTableRef(table, alias)
    const name = ref.alias ?? ref.name
    if (self.#state.aliases.includes(name)) {
      throw new Error(`"${name}" is already in this statement: give the FROM table another name.`)
    }
    return self.#next({
      from: Object.freeze(ref),
      aliases: [...self.#state.aliases, name],
    })
  }

  innerJoin<N extends Exclude<keyof DB & string, keyof S>>(
    this: JoinGate<Dia, HasFrom>,
    table: N,
    on: (tables: Tables<Joined<S, TableAlias<N>, Row<DB, N>>>) => ExpressionLike<boolean>,
  ): UpdateBuilder<DB, T, Joined<S, TableAlias<N>, Row<DB, N>>, Dia, O, HasFrom>
  innerJoin<N extends keyof DB & string, A extends string>(
    this: JoinGate<Dia, HasFrom>,
    table: N,
    alias: Exclude<A, keyof S>,
    on: (tables: Tables<Joined<S, A, Row<DB, N>>>) => ExpressionLike<boolean>,
  ): UpdateBuilder<DB, T, Joined<S, A, Row<DB, N>>, Dia, O, HasFrom>
  innerJoin(this: unknown, ...args: unknown[]): unknown {
    return (this as UpdateBuilder<DB, T, S, Dia, O, HasFrom>).#join("INNER", args)
  }

  leftJoin<N extends Exclude<keyof DB & string, keyof S>>(
    this: JoinGate<Dia, HasFrom>,
    table: N,
    on: (tables: Tables<Joined<S, TableAlias<N>, Row<DB, N>>>) => ExpressionLike<boolean>,
  ): UpdateBuilder<DB, T, Joined<S, TableAlias<N>, NullRow<Row<DB, N>>>, Dia, O, HasFrom>
  leftJoin<N extends keyof DB & string, A extends string>(
    this: JoinGate<Dia, HasFrom>,
    table: N,
    alias: Exclude<A, keyof S>,
    on: (tables: Tables<Joined<S, A, Row<DB, N>>>) => ExpressionLike<boolean>,
  ): UpdateBuilder<DB, T, Joined<S, A, NullRow<Row<DB, N>>>, Dia, O, HasFrom>
  leftJoin(this: unknown, ...args: unknown[]): unknown {
    return (this as UpdateBuilder<DB, T, S, Dia, O, HasFrom>).#join("LEFT", args)
  }

  #join(type: "INNER" | "LEFT", args: unknown[]): unknown {
    const { join, alias } = joinOf(
      type,
      args,
      this.#state.aliases,
      (extra) => this.#tables(extra),
      unwrapPredicate,
    )
    return this.#next({
      joins: [...this.#state.joins, join],
      aliases: [...this.#state.aliases, alias],
    })
  }

  orderBy(
    this: Needs<Dia, "UPDATE_ORDER_LIMIT", "UPDATE ... ORDER BY">,
    column: UniqueName<S>,
    direction?: "ASC" | "DESC",
    nulls?: "FIRST" | "LAST",
  ): UpdateBuilder<DB, T, S, Dia, O, HasFrom>
  orderBy(
    this: Needs<Dia, "UPDATE_ORDER_LIMIT", "UPDATE ... ORDER BY">,
    by: (tables: Tables<S>) => Ordering | Ordering[],
    direction?: "ASC" | "DESC",
    nulls?: "FIRST" | "LAST",
  ): UpdateBuilder<DB, T, S, Dia, O, HasFrom>
  orderBy(
    this: unknown,
    by: unknown,
    direction: "ASC" | "DESC" = "ASC",
    nulls?: "FIRST" | "LAST",
  ): unknown {
    const self = this as UpdateBuilder<DB, T, S, Dia, O, HasFrom>
    const terms =
      typeof by === "function"
        ? orderingsOf((by as (t: unknown) => unknown)(self.#tables()()), direction, nulls)
        : [
            orderNode(
              new OrderTerm(
                Object.freeze({ type: "column_ref", column: by as string, table: undefined }),
                direction,
                nulls,
              ),
            ),
          ]
    return self.#next({ orderBy: [...self.#state.orderBy, ...terms] })
  }

  limit(
    this: Needs<Dia, "UPDATE_ORDER_LIMIT", "UPDATE ... LIMIT">,
    n: number,
  ): UpdateBuilder<DB, T, S, Dia, O, HasFrom>
  limit(this: unknown, n: number): unknown {
    return (this as UpdateBuilder<DB, T, S, Dia, O, HasFrom>).#next({
      limit: Object.freeze({ type: "literal", value: n }),
    })
  }

  returning<K extends UniqueName<S>>(
    this: Gate<Dia, CanReturn<Dia>, "RETURNING">,
    ...names: K[]
  ): UpdateBuilder<DB, T, S, Dia, Merge<Base<O>, { [P in K]: TypeOfColumn<S, P> }>, HasFrom>
  returning<R extends Record<string, ExpressionLike<unknown>>>(
    this: Gate<Dia, CanReturn<Dia>, "RETURNING">,
    fields: (tables: Tables<S>) => R,
  ): UpdateBuilder<DB, T, S, Dia, Merge<Base<O>, FieldTypes<R>>, HasFrom>
  returning<R extends Record<string, ExpressionLike<unknown>>>(
    this: Gate<Dia, CanReturn<Dia>, "RETURNING">,
    fields: R,
  ): UpdateBuilder<DB, T, S, Dia, Merge<Base<O>, FieldTypes<R>>, HasFrom>
  returning<A extends Aliased<unknown, string>[]>(
    this: Gate<Dia, CanReturn<Dia>, "RETURNING">,
    ...items: A
  ): UpdateBuilder<DB, T, S, Dia, Merge<Base<O>, AliasedFields<A>>, HasFrom>
  returning(this: unknown, ...args: unknown[]): unknown {
    const self = this as UpdateBuilder<DB, T, S, Dia, O, HasFrom>
    const nodes = fieldNodes(args, "returning", self.#tables())
    return self.#next({ returning: [...self.#state.returning, ...nodes] })
  }

  returningAll(
    this: Gate<Dia, CanReturn<Dia>, "RETURNING">,
  ): UpdateBuilder<DB, T, S, Dia, Merge<Base<O>, Row<DB, T>>, HasFrom>
  returningAll(this: unknown): unknown {
    const self = this as UpdateBuilder<DB, T, S, Dia, O, HasFrom>
    return self.#next({ returning: [...self.#state.returning, starNode(self.#state.alias)] })
  }

  with<N extends string, R>(
    name: N,
    query: RowSource<R>,
    options?: { recursive?: boolean },
  ): UpdateBuilder<DB & { [K in N]: R }, T, S, Dia, O, HasFrom> {
    const cte: CTENode = { name, query: query.build(), recursive: options?.recursive === true }
    return this.#next({ ctes: [...this.#state.ctes, cte] }) as unknown as UpdateBuilder<
      DB & { [K in N]: R },
      T,
      S,
      Dia,
      O,
      HasFrom
    >
  }

  $call<R>(fn: (query: UpdateBuilder<DB, T, S, Dia, O, HasFrom>) => R): R {
    return fn(this)
  }

  build(): UpdateNode {
    if (this.#built) return this.#built
    const st = this.#state
    if (st.set.length === 0) {
      throw new Error("The UPDATE sets no column: call .set({ ... }).")
    }
    if (st.where === undefined && !st.allRows) {
      throw new Error(
        "UPDATE without a WHERE clause would change every row in the table. " +
          "Add .where(...) or, if that is intentional, call .allRows() to opt in.",
      )
    }
    if (st.joins.length > 0 && st.from === undefined && this.#ctx.dialect.name !== "mysql") {
      throw new Error(`UPDATE ... JOIN on ${this.#ctx.dialect.name} needs .from(table) first.`)
    }
    let node: UpdateNode = {
      type: "update",
      table: st.table,
      set: [...st.set],
      returning: [...st.returning],
      joins: [...st.joins],
      ctes: [...st.ctes],
    }
    if (st.where) node.where = st.where
    if (st.from) node.from = st.from
    if (st.orderBy.length > 0) node.orderBy = [...st.orderBy]
    if (st.limit) node.limit = st.limit
    if (st.softDeleteMode) node.softDeleteMode = st.softDeleteMode
    node =
      st.aliases.length === 1
        ? unqualifyStatement(node, st.alias)
        : { ...node, returning: node.returning.map((r) => stripAlias(r, st.alias)) }
    this.#built = deepFreeze(node)
    return this.#built
  }

  toSQL(): CompiledQuery {
    return this.#runner().toSQL()
  }

  exec(options?: { signal?: AbortSignal }): Promise<ExecuteResult> {
    return this.#runner().exec(options)
  }

  many(this: Returned<O>, options?: { signal?: AbortSignal }): Promise<O[]>
  many(this: unknown, options?: { signal?: AbortSignal }): unknown {
    return (this as UpdateBuilder<DB, T, S, Dia, O, HasFrom>).#runner().many(options)
  }

  one(this: Returned<O>, options?: { signal?: AbortSignal }): Promise<O>
  one(this: unknown, options?: { signal?: AbortSignal }): unknown {
    return (this as UpdateBuilder<DB, T, S, Dia, O, HasFrom>).#runner().one(options)
  }

  first(this: Returned<O>, options?: { signal?: AbortSignal }): Promise<O | null>
  first(this: unknown, options?: { signal?: AbortSignal }): unknown {
    return (this as UpdateBuilder<DB, T, S, Dia, O, HasFrom>).#runner().first(options)
  }

  explain(options?: {
    analyze?: boolean
    format?: "TEXT" | "JSON" | "YAML" | "XML"
  }): ExplainBuilder {
    return this.#runner().explain(options)
  }

  toCompiled<P extends Record<string, unknown> = Record<string, unknown>>(): CompiledQueryFn<P, O> {
    return this.#runner().toCompiled<P>()
  }

  #runner(): Runner<O> {
    return new Runner<O>(this.#ctx, () => this.build())
  }
}

export function update<DB, T extends keyof DB & string, Dia extends SQLDialect>(
  ctx: WriteContext,
  table: T,
): UpdateBuilder<DB, T, { [K in TableAlias<T>]: Row<DB, T> }, Dia> {
  const ref = parseTableRef(table)
  return new UpdateBuilder(ctx, {
    table: Object.freeze(ref),
    alias: ref.name,
    aliases: [ref.name],
    set: [],
    where: undefined,
    from: undefined,
    joins: [],
    orderBy: [],
    limit: undefined,
    returning: [],
    ctes: [],
    softDeleteMode: undefined,
    allRows: false,
  })
}
