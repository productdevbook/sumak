import type {
  CTENode,
  DeleteNode,
  ExpressionNode,
  JoinNode,
  OrderByNode,
  TableRefNode,
} from "../ast/nodes.ts"
import { unwrapPredicate } from "../ast/typed-expression.ts"
import type { CompiledQueryFn } from "../builder/compiled.ts"
import type { ExplainBuilder } from "../builder/explain.ts"
import type { Supports } from "../dialect/features.ts"
import { FEATURES } from "../dialect/features.ts"
import type { OneOptions } from "../driver/execute.ts"
import type { ExecuteResult } from "../driver/types.ts"
import { UnsupportedDialectFeatureError, ConflictingClausesError } from "../errors.ts"
import type { SelectRow } from "../schema/types.ts"
import type { CompiledQuery, SQLDialect } from "../types.ts"
import { nonNegativeInteger } from "../utils/integer.ts"
import { parseTableRef } from "../utils/table-ref.ts"
import type { Aliased, ExpressionLike, RowSource } from "./expression.ts"
import { OrderTerm, assertOrderColumn, orderNode } from "./expression.ts"
import type { AnyOf, Gate, In, Needs } from "./gate.ts"
import type { Merge, NullRow, Tables, TypeOfColumn, UniqueName } from "./scope.ts"
import { tableProxies } from "./scope.ts"
import type { TableAlias } from "./select.ts"
import type {
  AliasedFields,
  Base,
  FieldTypes,
  NoReturning,
  Ordering,
  Predicate,
  Returned,
  WriteContext,
} from "./write.ts"
import {
  Runner,
  and,
  deepFreeze,
  fieldNodes,
  joinOf,
  orderingsOf,
  predicateOf,
  starNode,
  unqualifyStatement,
} from "./write.ts"

type Row<DB, T extends keyof DB & string> = SelectRow<DB, T>

type Joined<S, A extends string, R> = Merge<S, { [K in A]: R }>

type CanReturn<D extends SQLDialect> = AnyOf<Supports<D, "RETURNING_DELETE">, In<D, "mssql">>

export interface DeleteState {
  readonly table: TableRefNode
  readonly alias: string
  readonly aliases: readonly string[]
  readonly where: ExpressionNode | undefined
  readonly using: TableRefNode | undefined
  readonly joins: readonly JoinNode[]
  readonly orderBy: readonly OrderByNode[]
  readonly limit: ExpressionNode | undefined
  readonly returning: readonly ExpressionNode[]
  readonly ctes: readonly CTENode[]
  readonly allRows: boolean
}

export class DeleteBuilder<
  DB,
  T extends keyof DB & string,
  S,
  Dia extends SQLDialect,
  O = NoReturning,
> {
  readonly #ctx: WriteContext
  readonly #state: DeleteState
  #built: DeleteNode | undefined

  /** @internal use `WriteRoot.deleteFrom()` */
  constructor(ctx: WriteContext, state: DeleteState) {
    this.#ctx = ctx
    this.#state = state
  }

  #next<S2 = S, O2 = O>(patch: Partial<DeleteState>): DeleteBuilder<DB, T, S2, Dia, O2> {
    return new DeleteBuilder<DB, T, S2, Dia, O2>(this.#ctx, { ...this.#state, ...patch })
  }

  #tables(extra?: string): () => unknown {
    return () =>
      tableProxies(extra === undefined ? this.#state.aliases : [...this.#state.aliases, extra])
  }

  where(predicate: Predicate<S>): DeleteBuilder<DB, T, S, Dia, O> {
    const node = predicateOf(predicate, ".where", this.#tables(), unwrapPredicate)
    return this.#next({ where: and(this.#state.where, "AND", node) })
  }

  allRows(): DeleteBuilder<DB, T, S, Dia, O> {
    return this.#next({ allRows: true })
  }

  using<N extends Exclude<keyof DB & string, keyof S>>(
    this: Gate<Dia, In<Dia, "pg">, "DELETE ... USING">,
    table: N,
  ): DeleteBuilder<DB, T, Joined<S, TableAlias<N>, Row<DB, N>>, Dia, O>
  using<N extends keyof DB & string, A extends string>(
    this: Gate<Dia, In<Dia, "pg">, "DELETE ... USING">,
    table: N,
    alias: Exclude<A, keyof S>,
  ): DeleteBuilder<DB, T, Joined<S, A, Row<DB, N>>, Dia, O>
  using(this: unknown, table: string, alias?: string): unknown {
    const self = this as DeleteBuilder<DB, T, S, Dia, O>
    if (self.#state.using) {
      throw new ConflictingClausesError(
        "DELETE ... USING takes one table: add the others with a subquery.",
      )
    }
    const ref = parseTableRef(table, alias)
    const name = ref.alias ?? ref.name
    if (self.#state.aliases.includes(name)) {
      throw new ConflictingClausesError(
        `"${name}" is already in this statement: give the USING table another name.`,
      )
    }
    return self.#next({ using: Object.freeze(ref), aliases: [...self.#state.aliases, name] })
  }

  innerJoin<N extends Exclude<keyof DB & string, keyof S>>(
    this: Gate<Dia, In<Dia, "mysql" | "mssql">, "DELETE ... JOIN (use .using() on pg)">,
    table: N,
    on: (tables: Tables<Joined<S, TableAlias<N>, Row<DB, N>>>) => ExpressionLike<boolean | null>,
  ): DeleteBuilder<DB, T, Joined<S, TableAlias<N>, Row<DB, N>>, Dia, O>
  innerJoin<N extends keyof DB & string, A extends string>(
    this: Gate<Dia, In<Dia, "mysql" | "mssql">, "DELETE ... JOIN (use .using() on pg)">,
    table: N,
    alias: Exclude<A, keyof S>,
    on: (tables: Tables<Joined<S, A, Row<DB, N>>>) => ExpressionLike<boolean | null>,
  ): DeleteBuilder<DB, T, Joined<S, A, Row<DB, N>>, Dia, O>
  innerJoin(this: unknown, ...args: unknown[]): unknown {
    return (this as DeleteBuilder<DB, T, S, Dia, O>).#join("INNER", args)
  }

  leftJoin<N extends Exclude<keyof DB & string, keyof S>>(
    this: Gate<Dia, In<Dia, "mysql" | "mssql">, "DELETE ... JOIN (use .using() on pg)">,
    table: N,
    on: (tables: Tables<Joined<S, TableAlias<N>, Row<DB, N>>>) => ExpressionLike<boolean | null>,
  ): DeleteBuilder<DB, T, Joined<S, TableAlias<N>, NullRow<Row<DB, N>>>, Dia, O>
  leftJoin<N extends keyof DB & string, A extends string>(
    this: Gate<Dia, In<Dia, "mysql" | "mssql">, "DELETE ... JOIN (use .using() on pg)">,
    table: N,
    alias: Exclude<A, keyof S>,
    on: (tables: Tables<Joined<S, A, Row<DB, N>>>) => ExpressionLike<boolean | null>,
  ): DeleteBuilder<DB, T, Joined<S, A, NullRow<Row<DB, N>>>, Dia, O>
  leftJoin(this: unknown, ...args: unknown[]): unknown {
    return (this as DeleteBuilder<DB, T, S, Dia, O>).#join("LEFT", args)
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
    this: Needs<Dia, "UPDATE_ORDER_LIMIT", "DELETE ... ORDER BY">,
    column: UniqueName<S>,
    direction?: "ASC" | "DESC",
    nulls?: "FIRST" | "LAST",
  ): DeleteBuilder<DB, T, S, Dia, O>
  orderBy(
    this: Needs<Dia, "UPDATE_ORDER_LIMIT", "DELETE ... ORDER BY">,
    by: (tables: Tables<S>) => Ordering | Ordering[],
    direction?: "ASC" | "DESC",
    nulls?: "FIRST" | "LAST",
  ): DeleteBuilder<DB, T, S, Dia, O>
  orderBy(
    this: unknown,
    by: unknown,
    direction: "ASC" | "DESC" = "ASC",
    nulls?: "FIRST" | "LAST",
  ): unknown {
    const self = this as DeleteBuilder<DB, T, S, Dia, O>
    if (typeof by === "string") assertOrderColumn(by)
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
    this: Needs<Dia, "UPDATE_ORDER_LIMIT", "DELETE ... LIMIT">,
    n: number,
  ): DeleteBuilder<DB, T, S, Dia, O>
  limit(this: unknown, n: number): unknown {
    return (this as DeleteBuilder<DB, T, S, Dia, O>).#next({
      limit: Object.freeze({ type: "literal", value: nonNegativeInteger(n, ".limit()") }),
    })
  }

  returning<K extends UniqueName<S>>(
    this: Gate<Dia, CanReturn<Dia>, "RETURNING">,
    ...names: K[]
  ): DeleteBuilder<DB, T, S, Dia, Merge<Base<O>, { [P in K]: TypeOfColumn<S, P> }>>
  returning<R extends Record<string, ExpressionLike<unknown>>>(
    this: Gate<Dia, CanReturn<Dia>, "RETURNING">,
    fields: (tables: Tables<S>) => R,
  ): DeleteBuilder<DB, T, S, Dia, Merge<Base<O>, FieldTypes<R>>>
  returning<R extends Record<string, ExpressionLike<unknown>>>(
    this: Gate<Dia, CanReturn<Dia>, "RETURNING">,
    fields: R,
  ): DeleteBuilder<DB, T, S, Dia, Merge<Base<O>, FieldTypes<R>>>
  returning<A extends Aliased<unknown, string>[]>(
    this: Gate<Dia, CanReturn<Dia>, "RETURNING">,
    ...items: A
  ): DeleteBuilder<DB, T, S, Dia, Merge<Base<O>, AliasedFields<A>>>
  returning(this: unknown, ...args: unknown[]): unknown {
    const self = this as DeleteBuilder<DB, T, S, Dia, O>
    const nodes = fieldNodes(args, "returning", self.#tables())
    return self.#next({ returning: [...self.#state.returning, ...nodes] })
  }

  returningAll(
    this: Gate<Dia, CanReturn<Dia>, "RETURNING">,
  ): DeleteBuilder<DB, T, S, Dia, Merge<Base<O>, Row<DB, T>>>
  returningAll(this: unknown): unknown {
    const self = this as DeleteBuilder<DB, T, S, Dia, O>
    return self.#next({ returning: [...self.#state.returning, starNode(self.#state.alias)] })
  }

  with<N extends string, R>(
    name: N,
    query: RowSource<R>,
    options?: { recursive?: boolean },
  ): DeleteBuilder<DB & { [K in N]: R }, T, S, Dia, O> {
    const cte: CTENode = { name, query: query.build(), recursive: options?.recursive === true }
    return this.#next({ ctes: [...this.#state.ctes, cte] }) as unknown as DeleteBuilder<
      DB & { [K in N]: R },
      T,
      S,
      Dia,
      O
    >
  }

  $call<R>(fn: (query: DeleteBuilder<DB, T, S, Dia, O>) => R): R {
    return fn(this)
  }

  $if(
    condition: boolean,
    apply: (query: DeleteBuilder<DB, T, S, Dia, O>) => DeleteBuilder<DB, T, S, Dia, O>,
  ): DeleteBuilder<DB, T, S, Dia, O> {
    return condition ? apply(this) : this
  }

  build(): DeleteNode {
    if (this.#built) return this.#built
    const st = this.#state
    let node: DeleteNode = {
      type: "delete",
      table: st.table,
      returning: [...st.returning],
      ctes: [...st.ctes],
      joins: [...st.joins],
    }
    if (st.where) node.where = st.where
    if (st.allRows) node.allRows = true
    if (st.using) node.using = st.using
    if (st.orderBy.length > 0 || st.limit) {
      const dialect = this.#ctx.dialect.name
      if (!(FEATURES.UPDATE_ORDER_LIMIT.dialects as readonly string[]).includes(dialect)) {
        throw new UnsupportedDialectFeatureError(dialect, "DELETE ... ORDER BY / LIMIT")
      }
      if (st.joins.length > 0 || st.using) {
        throw new ConflictingClausesError(
          "DELETE ... ORDER BY / LIMIT cannot be combined with joins or USING.",
        )
      }
      if (st.orderBy.length > 0) node.orderBy = [...st.orderBy]
      if (st.limit) node.limit = st.limit
    }
    if (st.aliases.length === 1) node = unqualifyStatement(node, st.alias)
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
    return (this as DeleteBuilder<DB, T, S, Dia, O>).#runner().many(options)
  }

  one(this: Returned<O>, options?: OneOptions): Promise<O>
  one(this: unknown, options?: OneOptions): unknown {
    return (this as DeleteBuilder<DB, T, S, Dia, O>).#runner().one(options)
  }

  first(this: Returned<O>, options?: { signal?: AbortSignal }): Promise<O | null>
  first(this: unknown, options?: { signal?: AbortSignal }): unknown {
    return (this as DeleteBuilder<DB, T, S, Dia, O>).#runner().first(options)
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

export function deleteFrom<DB, T extends keyof DB & string, Dia extends SQLDialect>(
  ctx: WriteContext,
  table: T,
): DeleteBuilder<DB, T, { [K in TableAlias<T>]: Row<DB, T> }, Dia> {
  const ref = parseTableRef(table)
  return new DeleteBuilder(ctx, {
    table: Object.freeze(ref),
    alias: ref.name,
    aliases: [ref.name],
    where: undefined,
    using: undefined,
    joins: [],
    orderBy: [],
    limit: undefined,
    returning: [],
    ctes: [],
    allRows: false,
  })
}
