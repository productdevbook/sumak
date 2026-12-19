import type {
  CTENode,
  ExpressionNode,
  MergeNode,
  SubqueryNode,
  TableRefNode,
} from "../ast/nodes.ts"
import { unwrapPredicate } from "../ast/typed-expression.ts"
import type { CompiledQueryFn } from "../builder/compiled.ts"
import type { ExplainBuilder } from "../builder/explain.ts"
import type { OneOptions } from "../driver/execute.ts"
import type { ExecuteResult } from "../driver/types.ts"
import {
  EmptyQueryError,
  ConflictingClausesError,
  InvalidQueryError,
  InvalidArgumentError,
} from "../errors.ts"
import type { SelectRow } from "../schema/types.ts"
import type { CompiledQuery, SQLDialect } from "../types.ts"
import { parseTableRef } from "../utils/table-ref.ts"
import type { Aliased, ExpressionLike, RowSource } from "./expression.ts"
import type { Needs } from "./gate.ts"
import type { Merge, Tables, TypeOfColumn, UniqueName } from "./scope.ts"
import { tableProxies } from "./scope.ts"
import type { TableAlias } from "./select.ts"
import { DerivedTable } from "./select.ts"
import type {
  AliasedFields,
  Base,
  FieldTypes,
  InsertRow,
  NoReturning,
  Predicate,
  Returned,
  UpdateRow,
  WriteContext,
  WriteTarget,
} from "./write.ts"
import {
  Runner,
  assignments,
  checkWritable,
  deepFreeze,
  fieldNodes,
  predicateOf,
  starNode,
  valueNode,
  writeTarget,
} from "./write.ts"

type Row<DB, T extends keyof DB & string> = SelectRow<DB, T>

type When = MergeNode["whens"][number]

export interface MergeState {
  readonly target: TableRefNode
  readonly targetAlias: string
  readonly source: TableRefNode | SubqueryNode
  readonly sourceAlias: string
  readonly on: ExpressionNode
  readonly whens: readonly When[]
  readonly returning: readonly ExpressionNode[]
  readonly ctes: readonly CTENode[]
}

export class MergeTarget<DB, T extends keyof DB & string, Dia extends SQLDialect> {
  readonly #ctx: WriteContext
  readonly #table: TableRefNode
  readonly #ctes: readonly CTENode[]

  /** @internal use `WriteRoot.mergeInto()` */
  constructor(ctx: WriteContext, table: TableRefNode, ctes: readonly CTENode[]) {
    this.#ctx = ctx
    this.#table = table
    this.#ctes = ctes
  }

  with<N extends string, R>(
    name: N,
    query: RowSource<R>,
    options?: { recursive?: boolean },
  ): MergeTarget<DB & { [K in N]: R }, T, Dia> {
    const cte: CTENode = { name, query: query.build(), recursive: options?.recursive === true }
    return new MergeTarget<DB & { [K in N]: R }, T, Dia>(this.#ctx, this.#table, [
      ...this.#ctes,
      cte,
    ])
  }

  using<N extends keyof DB & string>(
    source: N,
    on: (
      tables: Tables<
        Merge<{ [K in TableAlias<T>]: Row<DB, T> }, { [K in TableAlias<N>]: Row<DB, N> }>
      >,
    ) => ExpressionLike<boolean | null>,
  ): MergeBuilder<
    DB,
    T,
    { [K in TableAlias<T>]: Row<DB, T> },
    { [K in TableAlias<N>]: Row<DB, N> },
    Dia
  >
  using<N extends keyof DB & string, A extends string>(
    source: N,
    alias: Exclude<A, TableAlias<T>>,
    on: (
      tables: Tables<Merge<{ [K in TableAlias<T>]: Row<DB, T> }, { [K in A]: Row<DB, N> }>>,
    ) => ExpressionLike<boolean | null>,
  ): MergeBuilder<DB, T, { [K in TableAlias<T>]: Row<DB, T> }, { [K in A]: Row<DB, N> }, Dia>
  using<A extends string, R>(
    source: DerivedTable<Exclude<A, TableAlias<T>>, R>,
    on: (
      tables: Tables<Merge<{ [K in TableAlias<T>]: Row<DB, T> }, { [K in A]: R }>>,
    ) => ExpressionLike<boolean | null>,
  ): MergeBuilder<DB, T, { [K in TableAlias<T>]: Row<DB, T> }, { [K in A]: R }, Dia>
  using(...args: unknown[]): unknown {
    const [first, second, third] = args
    let source: TableRefNode | SubqueryNode
    let sourceAlias: string
    let on: unknown
    if (first instanceof DerivedTable) {
      if (first.node.type === "values_clause") {
        throw new InvalidQueryError(
          "MERGE ... USING (VALUES ...) is not supported: use a table or a derived SELECT.",
        )
      }
      source = first.node
      sourceAlias = first.alias
      on = second
    } else {
      const given = typeof second === "string" ? second : undefined
      on = given === undefined ? second : third
      const ref = parseTableRef(first as string)
      source = Object.freeze(ref)
      sourceAlias = given ?? ref.name
    }
    const targetAlias = this.#table.name
    if (sourceAlias === targetAlias) {
      throw new ConflictingClausesError(
        `The MERGE source and target are both "${targetAlias}": give the source another name, .using("table", "s", ...).`,
      )
    }
    const onNode = predicateOf(
      on,
      ".using",
      () => tableProxies([targetAlias, sourceAlias]),
      unwrapPredicate,
    )
    return new MergeBuilder(this.#ctx, {
      target: this.#table,
      targetAlias,
      source,
      sourceAlias,
      on: onNode,
      whens: [],
      returning: [],
      ctes: this.#ctes,
    })
  }
}

type CanReturn<D extends SQLDialect> = Needs<D, "MERGE_RETURNING", "RETURNING / OUTPUT on MERGE">

export class MergeBuilder<
  DB,
  T extends keyof DB & string,
  TS,
  SS,
  Dia extends SQLDialect,
  O = NoReturning,
> {
  readonly #ctx: WriteContext
  readonly #state: MergeState
  #built: MergeNode | undefined

  /** @internal use `WriteRoot.mergeInto()` */
  constructor(ctx: WriteContext, state: MergeState) {
    this.#ctx = ctx
    this.#state = state
  }

  #next<O2 = O>(patch: Partial<MergeState>): MergeBuilder<DB, T, TS, SS, Dia, O2> {
    return new MergeBuilder<DB, T, TS, SS, Dia, O2>(this.#ctx, { ...this.#state, ...patch })
  }

  #write(): WriteTarget | undefined {
    return writeTarget(this.#ctx, this.#state.target)
  }

  #add(when: When): MergeBuilder<DB, T, TS, SS, Dia, O> {
    return this.#next({ whens: [...this.#state.whens, when] })
  }

  #tables(only?: "target" | "source"): () => unknown {
    const st = this.#state
    return () =>
      tableProxies(
        only === "target"
          ? [st.targetAlias]
          : only === "source"
            ? [st.sourceAlias]
            : [st.targetAlias, st.sourceAlias],
      )
  }

  #condition(
    condition: unknown,
    only: "target" | "source" | undefined,
    method: string,
  ): ExpressionNode | undefined {
    return condition === undefined
      ? undefined
      : predicateOf(condition, method, this.#tables(only), unwrapPredicate)
  }

  whenMatched(condition?: Predicate<Merge<TS, SS>>): MatchedClause<DB, T, TS, SS, Dia, O> {
    const cond = this.#condition(condition, undefined, ".whenMatched")
    return new MatchedClause<DB, T, TS, SS, Dia, O>(
      this.#tables(),
      (action, set) => this.#add({ type: "matched", condition: cond, action, set }),
      this.#write(),
    )
  }

  whenNotMatched(condition?: Predicate<SS>): NotMatchedClause<DB, T, TS, SS, Dia, O> {
    const cond = this.#condition(condition, "source", ".whenNotMatched")
    return new NotMatchedClause<DB, T, TS, SS, Dia, O>(
      this.#tables("source"),
      (columns, values) => this.#add({ type: "not_matched", condition: cond, columns, values }),
      this.#write(),
    )
  }

  whenNotMatchedBySource(condition?: Predicate<TS>): BySourceClause<DB, T, TS, SS, Dia, O> {
    const cond = this.#condition(condition, "target", ".whenNotMatchedBySource")
    return new BySourceClause<DB, T, TS, SS, Dia, O>(
      this.#tables("target"),
      (action, set) => this.#add({ type: "not_matched_by_source", condition: cond, action, set }),
      this.#write(),
    )
  }

  returning<K extends UniqueName<Merge<TS, SS>>>(
    this: CanReturn<Dia>,
    ...names: K[]
  ): MergeBuilder<DB, T, TS, SS, Dia, Merge<Base<O>, { [P in K]: TypeOfColumn<Merge<TS, SS>, P> }>>
  returning<R extends Record<string, ExpressionLike<unknown>>>(
    this: CanReturn<Dia>,
    fields: (tables: Tables<Merge<TS, SS>>) => R,
  ): MergeBuilder<DB, T, TS, SS, Dia, Merge<Base<O>, FieldTypes<R>>>
  returning<R extends Record<string, ExpressionLike<unknown>>>(
    this: CanReturn<Dia>,
    fields: R,
  ): MergeBuilder<DB, T, TS, SS, Dia, Merge<Base<O>, FieldTypes<R>>>
  returning<A extends Aliased<unknown, string>[]>(
    this: CanReturn<Dia>,
    ...items: A
  ): MergeBuilder<DB, T, TS, SS, Dia, Merge<Base<O>, AliasedFields<A>>>
  returning(this: unknown, ...args: unknown[]): unknown {
    const self = this as MergeBuilder<DB, T, TS, SS, Dia, O>
    const nodes = fieldNodes(args, "returning", self.#tables())
    return self.#next({ returning: [...self.#state.returning, ...nodes] })
  }

  returningAll(this: CanReturn<Dia>): MergeBuilder<DB, T, TS, SS, Dia, Merge<Base<O>, Row<DB, T>>>
  returningAll(this: unknown): unknown {
    const self = this as MergeBuilder<DB, T, TS, SS, Dia, O>
    return self.#next({ returning: [...self.#state.returning, starNode(self.#state.targetAlias)] })
  }

  $call<R>(fn: (query: MergeBuilder<DB, T, TS, SS, Dia, O>) => R): R {
    return fn(this)
  }

  $if(
    condition: boolean,
    apply: (query: MergeBuilder<DB, T, TS, SS, Dia, O>) => MergeBuilder<DB, T, TS, SS, Dia, O>,
  ): MergeBuilder<DB, T, TS, SS, Dia, O> {
    return condition ? apply(this) : this
  }

  build(): MergeNode {
    if (this.#built) return this.#built
    const st = this.#state
    if (st.whens.length === 0) {
      throw new EmptyQueryError(
        "The MERGE has no WHEN clause: add .whenMatched(), .whenNotMatched() or .whenNotMatchedBySource().",
      )
    }
    const node: MergeNode = {
      type: "merge",
      target: st.target,
      source: st.source,
      sourceAlias: st.sourceAlias,
      on: st.on,
      whens: [...st.whens],
      returning: [...st.returning],
      ctes: [...st.ctes],
    }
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
    return (this as MergeBuilder<DB, T, TS, SS, Dia, O>).#runner().many(options)
  }

  one(this: Returned<O>, options?: OneOptions): Promise<O>
  one(this: unknown, options?: OneOptions): unknown {
    return (this as MergeBuilder<DB, T, TS, SS, Dia, O>).#runner().one(options)
  }

  first(this: Returned<O>, options?: { signal?: AbortSignal }): Promise<O | null>
  first(this: unknown, options?: { signal?: AbortSignal }): unknown {
    return (this as MergeBuilder<DB, T, TS, SS, Dia, O>).#runner().first(options)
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

type Assigned = { column: string; value: ExpressionNode }[]

export class MatchedClause<DB, T extends keyof DB & string, TS, SS, Dia extends SQLDialect, O> {
  readonly #tables: () => unknown
  readonly #done: (action: "update" | "delete", set?: Assigned) => unknown
  readonly #write: WriteTarget | undefined

  /** @internal */
  constructor(
    tables: () => unknown,
    done: (action: "update" | "delete", set?: Assigned) => unknown,
    write?: WriteTarget,
  ) {
    this.#tables = tables
    this.#done = done
    this.#write = write
  }

  update(
    set: UpdateRow<DB[T]> | ((tables: Tables<Merge<TS, SS>>) => UpdateRow<DB[T]>),
  ): MergeBuilder<DB, T, TS, SS, Dia, O> {
    return this.#done(
      "update",
      assignments(set, this.#tables, ".whenMatched().update", this.#write),
    ) as MergeBuilder<DB, T, TS, SS, Dia, O>
  }

  delete(): MergeBuilder<DB, T, TS, SS, Dia, O> {
    return this.#done("delete") as MergeBuilder<DB, T, TS, SS, Dia, O>
  }
}

export class BySourceClause<DB, T extends keyof DB & string, TS, SS, Dia extends SQLDialect, O> {
  readonly #tables: () => unknown
  readonly #done: (action: "update" | "delete", set?: Assigned) => unknown
  readonly #write: WriteTarget | undefined

  /** @internal */
  constructor(
    tables: () => unknown,
    done: (action: "update" | "delete", set?: Assigned) => unknown,
    write?: WriteTarget,
  ) {
    this.#tables = tables
    this.#done = done
    this.#write = write
  }

  update(
    set: UpdateRow<DB[T]> | ((tables: Tables<TS>) => UpdateRow<DB[T]>),
  ): MergeBuilder<DB, T, TS, SS, Dia, O> {
    return this.#done(
      "update",
      assignments(set, this.#tables, ".whenNotMatchedBySource().update", this.#write),
    ) as MergeBuilder<DB, T, TS, SS, Dia, O>
  }

  delete(): MergeBuilder<DB, T, TS, SS, Dia, O> {
    return this.#done("delete") as MergeBuilder<DB, T, TS, SS, Dia, O>
  }
}

export class NotMatchedClause<DB, T extends keyof DB & string, TS, SS, Dia extends SQLDialect, O> {
  readonly #tables: () => unknown
  readonly #done: (columns: string[], values: ExpressionNode[]) => unknown
  readonly #write: WriteTarget | undefined

  /** @internal */
  constructor(
    tables: () => unknown,
    done: (columns: string[], values: ExpressionNode[]) => unknown,
    write?: WriteTarget,
  ) {
    this.#tables = tables
    this.#done = done
    this.#write = write
  }

  insert(
    row: InsertRow<DB[T]> | ((tables: Tables<SS>) => InsertRow<DB[T]>),
  ): MergeBuilder<DB, T, TS, SS, Dia, O> {
    const resolved =
      typeof row === "function" ? (row as (t: unknown) => unknown)(this.#tables()) : row
    if (typeof resolved !== "object" || resolved === null || Array.isArray(resolved)) {
      throw new InvalidArgumentError(
        `.whenNotMatched().insert() takes a row object (or a callback that returns one); got ${resolved === undefined ? "undefined: is a return missing?" : typeof resolved}.`,
      )
    }
    const entries = Object.entries(resolved).filter(([, v]) => v !== undefined)
    if (entries.length === 0) {
      throw new EmptyQueryError(".whenNotMatched().insert({}) needs at least one column.")
    }
    for (const [column] of entries) checkWritable(this.#write, column)
    return this.#done(
      entries.map(([c]) => c),
      entries.map(([c, v]) => valueNode(v, this.#write, c)),
    ) as MergeBuilder<DB, T, TS, SS, Dia, O>
  }
}

export function mergeInto<DB, T extends keyof DB & string, Dia extends SQLDialect>(
  ctx: WriteContext,
  table: T,
): MergeTarget<DB, T, Dia> {
  return new MergeTarget<DB, T, Dia>(ctx, Object.freeze(parseTableRef(table)), [])
}
