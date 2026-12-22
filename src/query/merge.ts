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
import type { OneOptions, RunOptions, StreamOptions } from "../driver/execute.ts"
import { assertStandardSchema } from "../driver/row-validation.ts"
import { assertLabel } from "../driver/statement.ts"
import type { ExecuteResult } from "../driver/types.ts"
import {
  EmptyQueryError,
  ConflictingClausesError,
  InvalidQueryError,
  InvalidArgumentError,
} from "../errors.ts"
import type { StandardSchemaOutput, StandardSchemaV1 } from "../schema/standard-schema.ts"
import type { SelectRow } from "../schema/types.ts"
import type { CompiledQuery, SQLDialect } from "../types.ts"
import { parseTableRef } from "../utils/table-ref.ts"
import { BATCH, batchEntry } from "./batch-item.ts"
import type { BatchEntry, WriteOutcome } from "./batch-item.ts"
import { Draft } from "./draft.ts"
import type { Aliased, ExpressionLike, RowSource } from "./expression.ts"
import type { Needs } from "./gate.ts"
import type { ScopeSource } from "./known-columns.ts"
import { writeSources } from "./known-columns.ts"
import type { Narrowed, Narrowing, NotNullRow } from "./row-types.ts"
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
  defaultEntries,
  hasThunks,
  onUpdateAssignments,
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
  readonly rowSchema?: StandardSchemaV1 | undefined
  readonly target: TableRefNode
  readonly targetAlias: string
  readonly source: TableRefNode | SubqueryNode
  readonly sourceAlias: string
  readonly on: ExpressionNode
  readonly whens: readonly When[]
  readonly returning: readonly ExpressionNode[]
  readonly ctes: readonly CTENode[]
  readonly label?: string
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

  /**
   * Adds a common table expression to the statement.
   *
   * @example
   * ```ts
   * db.mergeInto("users")
   *   .with("authors", db.selectFrom("posts").select("userId"))
   *   .using("authors", ({ users, authors }) => authors.userId.eq(users.id))
   *   .whenMatched()
   *   .update({ active: true })
   *   .toSQL()
   * // WITH "authors" AS (SELECT "userId" FROM "posts") MERGE INTO "users" USING
   * //   "authors" AS "authors" ON ("authors"."userId" = "users"."id") WHEN MATCHED THEN
   * //   UPDATE SET "active" = $1
   * // params: [true]
   * ```
   */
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

  /**
   * Names the source rows and the ON condition: a table (optionally with an alias) or a
   * query named with `.as()`. PostgreSQL 15 and SQL Server.
   *
   * @example
   * ```ts
   * db.mergeInto("users")
   *   .using("posts", "p", ({ users, p }) => p.userId.eq(users.id))
   *   .whenMatched()
   *   .delete()
   *   .toSQL()
   * // MERGE INTO "users" USING "posts" AS "p" ON ("p"."userId" = "users"."id") WHEN
   * //   MATCHED THEN DELETE
   * ```
   */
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
      if (first.node.type === "table_function") {
        throw new InvalidQueryError(
          "MERGE ... USING a table function is not supported: select from it and name that query.",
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
      () =>
        tableProxies(
          writeSources(
            this.#table,
            [{ ...source, alias: sourceAlias }],
            this.#ctx.schema,
            this.#ctes,
          ),
        ),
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

  #sources(only?: "target" | "source"): ScopeSource[] {
    const st = this.#state
    const read = { ...st.source, alias: st.sourceAlias }
    const [target, source] = writeSources(st.target, [read], this.#ctx.schema, st.ctes)
    if (only === undefined) return [target!, source!]
    return [only === "target" ? target! : source!]
  }

  #tables(only?: "target" | "source"): () => unknown {
    return () => tableProxies(this.#sources(only))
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

  /**
   * Adds a `WHEN MATCHED` branch, optionally with a condition. Finish it with `update()` or
   * `delete()`.
   *
   * @example
   * ```ts
   * db.mergeInto("users")
   *   .using("posts", ({ users, posts }) => posts.userId.eq(users.id))
   *   .whenMatched()
   *   .update({ active: true })
   *   .toSQL()
   * // MERGE INTO "users" USING "posts" AS "posts" ON ("posts"."userId" = "users"."id")
   * //   WHEN MATCHED THEN UPDATE SET "active" = $1
   * // params: [true]
   * ```
   */
  whenMatched(condition?: Predicate<Merge<TS, SS>>): MatchedClause<DB, T, TS, SS, Dia, O> {
    const cond = this.#condition(condition, undefined, ".whenMatched")
    return new MatchedClause<DB, T, TS, SS, Dia, O>(
      this.#tables(),
      (action, set) => this.#add({ type: "matched", condition: cond, action, set }),
      this.#write(),
    )
  }

  /**
   * Adds a `WHEN NOT MATCHED` branch for source rows with no target row. Finish it with
   * `insert()`.
   *
   * @example
   * ```ts
   * db.mergeInto("users")
   *   .using("posts", ({ users, posts }) => posts.userId.eq(users.id))
   *   .whenNotMatched()
   *   .insert(({ posts }) => ({ name: posts.title, email: posts.title }))
   *   .toSQL()
   * // MERGE INTO "users" USING "posts" AS "posts" ON ("posts"."userId" = "users"."id")
   * //   WHEN NOT MATCHED THEN INSERT ("name", "email") VALUES ("posts"."title",
   * //   "posts"."title")
   * ```
   */
  whenNotMatched(condition?: Predicate<SS>): NotMatchedClause<DB, T, TS, SS, Dia, O> {
    const cond = this.#condition(condition, "source", ".whenNotMatched")
    return new NotMatchedClause<DB, T, TS, SS, Dia, O>(
      this.#tables("source"),
      (columns, values) => this.#add({ type: "not_matched", condition: cond, columns, values }),
      this.#write(),
    )
  }

  /**
   * Adds a `WHEN NOT MATCHED BY SOURCE` branch for target rows with no source row. Finish it
   * with `update()` or `delete()`.
   *
   * @example
   * ```ts
   * db.mergeInto("users")
   *   .using("posts", ({ users, posts }) => posts.userId.eq(users.id))
   *   .whenNotMatchedBySource()
   *   .delete()
   *   .toSQL()
   * // MERGE INTO "users" USING "posts" AS "posts" ON ("posts"."userId" = "users"."id")
   * //   WHEN NOT MATCHED BY SOURCE THEN DELETE
   * ```
   */
  whenNotMatchedBySource(condition?: Predicate<TS>): BySourceClause<DB, T, TS, SS, Dia, O> {
    const cond = this.#condition(condition, "target", ".whenNotMatchedBySource")
    return new BySourceClause<DB, T, TS, SS, Dia, O>(
      this.#tables("target"),
      (action, set) => this.#add({ type: "not_matched_by_source", condition: cond, action, set }),
      this.#write(),
    )
  }

  /**
   * Returns the named columns of the affected rows (PostgreSQL 17). It makes `many()`,
   * `one()` and `first()` available.
   *
   * @example
   * ```ts
   * db17.mergeInto("users")
   *   .using("posts", ({ users, posts }) => posts.userId.eq(users.id))
   *   .whenMatched()
   *   .update({ active: true })
   *   .returning("name")
   *   .toSQL()
   * // MERGE INTO "users" USING "posts" AS "posts" ON ("posts"."userId" = "users"."id")
   * //   WHEN MATCHED THEN UPDATE SET "active" = $1 RETURNING "name"
   * // params: [true]
   * ```
   */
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
    const nodes = fieldNodes(args, "returning", () => self.#sources())
    return self.#next({ returning: [...self.#state.returning, ...nodes] })
  }

  /**
   * Returns every column of the affected rows (PostgreSQL 17).
   *
   * @example
   * ```ts
   * db17.mergeInto("users")
   *   .using("posts", ({ users, posts }) => posts.userId.eq(users.id))
   *   .whenMatched()
   *   .update({ active: true })
   *   .returningAll()
   *   .toSQL()
   * // MERGE INTO "users" USING "posts" AS "posts" ON ("posts"."userId" = "users"."id")
   * //   WHEN MATCHED THEN UPDATE SET "active" = $1 RETURNING "users".*
   * // params: [true]
   * ```
   */
  returningAll(this: CanReturn<Dia>): MergeBuilder<DB, T, TS, SS, Dia, Merge<Base<O>, Row<DB, T>>>
  returningAll(this: unknown): unknown {
    const self = this as MergeBuilder<DB, T, TS, SS, Dia, O>
    return self.#next({ returning: [...self.#state.returning, starNode(self.#state.targetAlias)] })
  }

  /**
   * Passes the builder to `fn` and returns what `fn` returns. Use it to keep a reusable
   * piece of a query in a function.
   *
   * @example
   * ```ts
   * db.mergeInto("users")
   *   .using("posts", ({ users, posts }) => posts.userId.eq(users.id))
   *   .whenMatched()
   *   .update({ active: true })
   *   .$call((q) => q.whenNotMatchedBySource().delete())
   *   .toSQL()
   * // MERGE INTO "users" USING "posts" AS "posts" ON ("posts"."userId" = "users"."id")
   * //   WHEN MATCHED THEN UPDATE SET "active" = $1 WHEN NOT MATCHED BY SOURCE THEN DELETE
   * // params: [true]
   * ```
   */
  $call<R>(fn: (query: MergeBuilder<DB, T, TS, SS, Dia, O>) => R): R {
    return fn(this)
  }

  /**
   * Applies `apply` only when `condition` is true.
   *
   * @example
   * ```ts
   * db.mergeInto("users")
   *   .using("posts", ({ users, posts }) => posts.userId.eq(users.id))
   *   .whenMatched()
   *   .update({ active: true })
   *   .$if(true, (q) => q.whenNotMatchedBySource().delete())
   *   .toSQL()
   * // MERGE INTO "users" USING "posts" AS "posts" ON ("posts"."userId" = "users"."id")
   * //   WHEN MATCHED THEN UPDATE SET "active" = $1 WHEN NOT MATCHED BY SOURCE THEN DELETE
   * // params: [true]
   * ```
   */
  $if(
    condition: boolean,
    apply: (query: MergeBuilder<DB, T, TS, SS, Dia, O>) => MergeBuilder<DB, T, TS, SS, Dia, O>,
  ): MergeBuilder<DB, T, TS, SS, Dia, O> {
    return condition ? apply(this) : this
  }

  /**
   * Names the statement in query events, logs and spans. `toSQL()` does not change; with
   * `sumak({ sqlComments: true })` the text sent starts with `/* label=... *\/`. The run option
   * `label` wins over it. Use fixed names written in the code, never a value from a request.
   *
   * @example
   * ```ts
   * db.mergeInto("users")
   *   .using("posts", ({ users, posts }) => posts.userId.eq(users.id))
   *   .whenMatched()
   *   .update({ active: true })
   *   .label("users.activateAuthors")
   *   .toSQL()
   * ```
   */
  label(name: string): MergeBuilder<DB, T, TS, SS, Dia, O> {
    return this.#next({ label: assertLabel(name) })
  }

  /**
   * Returns the frozen statement node. `db.compile(node)` prints it.
   *
   * @example
   * ```ts
   * const node = db.mergeInto("users")
   *   .using("posts", ({ users, posts }) => posts.userId.eq(users.id))
   *   .whenMatched()
   *   .update({ active: true })
   *   .build()
   * db.compile(node)
   * // MERGE INTO "users" USING "posts" AS "posts" ON ("posts"."userId" = "users"."id")
   * //   WHEN MATCHED THEN UPDATE SET "active" = $1
   * // params: [true]
   * ```
   */
  build(): MergeNode {
    return deepFreeze(this.#node())
  }

  /** The statement before it is frozen, for what no code outside sumak sees. */
  #node(): MergeNode {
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
      whens: st.whens.map((when) => this.#withApplicationValues(when)),
      returning: [...st.returning],
      ctes: [...st.ctes],
    }
    if (st.label !== undefined) node.label = st.label
    const target = this.#write()
    if (!hasThunks(target, "defaultFn") && !hasThunks(target, "onUpdateFn")) this.#built = node
    return node
  }

  #withApplicationValues(when: When): When {
    const target = this.#write()
    if (when.type === "not_matched") {
      const added = defaultEntries(target, when.columns)
      if (added.length === 0) return when
      return {
        ...when,
        columns: [...when.columns, ...added.map(([column]) => column)],
        values: [...when.values, ...added.map(([, value]) => value)],
      }
    }
    if (when.action !== "update") return when
    const set = when.set ?? []
    const added = onUpdateAssignments(
      target,
      set.map((s) => s.column),
    )
    return added.length === 0 ? when : { ...when, set: [...set, ...added] }
  }

  /**
   * Compiles the statement to `{ sql, params }`. Nothing is sent to the database. `pretty` puts
   * each clause on a line of its own.
   *
   * @example
   * ```ts
   * db.mergeInto("users")
   *   .using("posts", ({ users, posts }) => posts.userId.eq(users.id))
   *   .whenMatched()
   *   .update({ active: true })
   *   .toSQL()
   * // MERGE INTO "users" USING "posts" AS "posts" ON ("posts"."userId" = "users"."id")
   * //   WHEN MATCHED THEN UPDATE SET "active" = $1
   * // params: [true]
   * ```
   */
  toSQL(options?: { pretty?: boolean }): CompiledQuery {
    return this.#runner().toSQL(options)
  }

  /**
   * The statement as text with every value written into it, for a log or a database console. Do
   * not execute it: the run methods bind the values.
   *
   * @example
   * ```ts
   * db.mergeInto("users")
   *   .using("posts", ({ users, posts }) => posts.userId.eq(users.id))
   *   .whenMatched()
   *   .update({ active: true })
   *   .toDebugSQL()
   * // MERGE INTO "users" USING "posts" AS "posts" ON ("posts"."userId" = "users"."id")
   * //   WHEN MATCHED THEN UPDATE SET "active" = TRUE
   * ```
   */
  toDebugSQL(): string {
    return this.#runner().toDebugSQL()
  }

  /**
   * Runs the statement and returns `{ affected }`, the number of rows it changed. Needs a
   * `driver`; without one it throws `MissingDriverError`.
   *
   * @example
   * ```ts
   * const { affected } = await db.mergeInto("users")
   *   .using("posts", ({ users, posts }) => posts.userId.eq(users.id))
   *   .whenMatched()
   *   .update({ active: true })
   *   .exec()
   * // MERGE INTO "users" USING "posts" AS "posts" ON ("posts"."userId" = "users"."id")
   * //   WHEN MATCHED THEN UPDATE SET "active" = $1
   * // params: [true]
   * ```
   */
  exec(options?: RunOptions): Promise<ExecuteResult> {
    return this.#runner().exec(options)
  }

  /**
   * Checks every row against a Standard Schema (zod, valibot, arktype, `sumak/validate`) before it
   * is returned, and returns what the schema makes of it. A row the schema refuses throws
   * `ResultValidationError`. It runs where rows are read: `.many()`, `.one()`, `.first()`,
   * `.stream()`, `db.batch()` and compiled queries, not `.exec()`: the write has already happened
   * when a row is refused. A second call replaces the first schema.
   *
   * @example
   * ```ts
   * import { z } from "zod"
   *
   * const rows = await db17.mergeInto("users")
   *   .using("posts", ({ users, posts }) => posts.userId.eq(users.id))
   *   .whenMatched()
   *   .delete()
   *   .returning("name", "age")
   *   .validateWith(z.object({ name: z.string(), age: z.number().nullable() }))
   *   .many()
   * // MERGE INTO "users" USING "posts" AS "posts" ON ("posts"."userId" = "users"."id")
   * //   WHEN MATCHED THEN DELETE RETURNING "name", "age"
   * ```
   */
  validateWith<V extends StandardSchemaV1>(
    this: Returned<O>,
    schema: V,
  ): MergeBuilder<DB, T, TS, SS, Dia, StandardSchemaOutput<V>>
  validateWith(this: unknown, schema: StandardSchemaV1): unknown {
    assertStandardSchema(schema)
    return (this as MergeBuilder<DB, T, TS, SS, Dia, O>).#next({ rowSchema: schema })
  }

  /**
   * Gives the named columns of the row a narrower type. Types only: the statement is the same and
   * nothing is checked at run time, so a wrong type here is a wrong row there. A type that does not
   * fit the current one is a type error.
   *
   * @example
   * ```ts
   * db17.mergeInto("users")
   *   .using("posts", ({ users, posts }) => posts.userId.eq(users.id))
   *   .whenMatched()
   *   .delete()
   *   .returning("name", "age")
   *   .$narrowType<{ age: 18 | 21 }>()
   *   .toSQL()
   * // MERGE INTO "users" USING "posts" AS "posts" ON ("posts"."userId" = "users"."id")
   * //   WHEN MATCHED THEN DELETE RETURNING "name", "age"
   * ```
   */
  $narrowType<N extends Narrowing<O, N>>(
    this: Returned<O>,
  ): MergeBuilder<DB, T, TS, SS, Dia, Narrowed<O, N>>
  $narrowType(this: unknown): unknown {
    return this
  }

  /**
   * Takes `null` out of the named columns. Types only: nothing is checked at run time.
   *
   * @example
   * ```ts
   * db17.mergeInto("users")
   *   .using("posts", ({ users, posts }) => posts.userId.eq(users.id))
   *   .whenMatched()
   *   .delete()
   *   .returning("name", "age")
   *   .$notNull<"age">()
   *   .toSQL()
   * // MERGE INTO "users" USING "posts" AS "posts" ON ("posts"."userId" = "users"."id")
   * //   WHEN MATCHED THEN DELETE RETURNING "name", "age"
   * ```
   */
  $notNull<K extends keyof O>(this: Returned<O>): MergeBuilder<DB, T, TS, SS, Dia, NotNullRow<O, K>>
  $notNull(this: unknown): unknown {
    return this
  }

  /**
   * Replaces the row type. Types only: nothing is checked at run time, and any type is accepted.
   *
   * @example
   * ```ts
   * db17.mergeInto("users")
   *   .using("posts", ({ users, posts }) => posts.userId.eq(users.id))
   *   .whenMatched()
   *   .delete()
   *   .returning("name", "age")
   *   .$castTo<{ name: string; age: number }>()
   *   .toSQL()
   * // MERGE INTO "users" USING "posts" AS "posts" ON ("posts"."userId" = "users"."id")
   * //   WHEN MATCHED THEN DELETE RETURNING "name", "age"
   * ```
   */
  $castTo<R>(this: Returned<O>): MergeBuilder<DB, T, TS, SS, Dia, R>
  $castTo(this: unknown): unknown {
    return this
  }

  /**
   * Runs the statement and returns every row it returns. Needs `.returning(...)` first:
   * without it the call is a type error, and a JavaScript caller gets `NoReturningError`.
   *
   * @example
   * ```ts
   * const rows = await db17.mergeInto("users")
   *   .using("posts", ({ users, posts }) => posts.userId.eq(users.id))
   *   .whenMatched()
   *   .update({ active: true })
   *   .returning("name")
   *   .many()
   * // MERGE INTO "users" USING "posts" AS "posts" ON ("posts"."userId" = "users"."id")
   * //   WHEN MATCHED THEN UPDATE SET "active" = $1 RETURNING "name"
   * // params: [true]
   * ```
   */
  many(this: Returned<O>, options?: RunOptions): Promise<O[]>
  many(this: unknown, options?: RunOptions): unknown {
    return (this as MergeBuilder<DB, T, TS, SS, Dia, O>).#runner().many(options)
  }

  /**
   * Runs the statement and returns the one row it must return: `NotFoundError` for none,
   * `TooManyRowsError` for more. Needs `.returning(...)` first.
   *
   * @example
   * ```ts
   * const row = await db17.mergeInto("users")
   *   .using("posts", ({ users, posts }) => posts.userId.eq(users.id))
   *   .whenMatched()
   *   .update({ active: true })
   *   .returning("name")
   *   .one()
   * // MERGE INTO "users" USING "posts" AS "posts" ON ("posts"."userId" = "users"."id")
   * //   WHEN MATCHED THEN UPDATE SET "active" = $1 RETURNING "name"
   * // params: [true]
   * ```
   */
  one(this: Returned<O>, options?: OneOptions): Promise<O>
  one(this: unknown, options?: OneOptions): unknown {
    return (this as MergeBuilder<DB, T, TS, SS, Dia, O>).#runner().one(options)
  }

  /**
   * Runs the statement and returns its first row, or `null`. Needs `.returning(...)` first.
   *
   * @example
   * ```ts
   * const row = await db17.mergeInto("users")
   *   .using("posts", ({ users, posts }) => posts.userId.eq(users.id))
   *   .whenMatched()
   *   .update({ active: true })
   *   .returning("name")
   *   .first()
   * // MERGE INTO "users" USING "posts" AS "posts" ON ("posts"."userId" = "users"."id")
   * //   WHEN MATCHED THEN UPDATE SET "active" = $1 RETURNING "name"
   * // params: [true]
   * ```
   */
  first(this: Returned<O>, options?: RunOptions): Promise<O | null>
  first(this: unknown, options?: RunOptions): unknown {
    return (this as MergeBuilder<DB, T, TS, SS, Dia, O>).#runner().first(options)
  }

  /**
   * Runs the statement and yields the rows it returns one at a time. Needs `.returning(...)`
   * first and a driver that can stream. Read the stream to its end: a `break` stops the statement,
   * and outside a transaction what it had written may be undone or kept.
   *
   * @example
   * ```ts
   * const rows = db17.mergeInto("users")
   *   .using("posts", ({ users, posts }) => posts.userId.eq(users.id))
   *   .whenMatched()
   *   .update({ active: true })
   *   .returning("name")
   *   .stream()
   * for await (const row of rows) console.log(row)
   * // MERGE INTO "users" USING "posts" AS "posts" ON ("posts"."userId" = "users"."id")
   * //   WHEN MATCHED THEN UPDATE SET "active" = $1 RETURNING "name"
   * // params: [true]
   * ```
   */
  stream(this: Returned<O>, options?: StreamOptions): AsyncIterable<O>
  stream(this: unknown, options?: StreamOptions): unknown {
    return (this as MergeBuilder<DB, T, TS, SS, Dia, O>).#runner().stream(options)
  }

  /**
   * Returns an `EXPLAIN` of the statement.
   *
   * @example
   * ```ts
   * db.mergeInto("users")
   *   .using("posts", ({ users, posts }) => posts.userId.eq(users.id))
   *   .whenMatched()
   *   .update({ active: true })
   *   .explain()
   *   .toSQL()
   * // EXPLAIN MERGE INTO "users" USING "posts" AS "posts" ON ("posts"."userId" =
   * //   "users"."id") WHEN MATCHED THEN UPDATE SET "active" = $1
   * // params: [true]
   * ```
   */
  explain(options?: {
    analyze?: boolean
    format?: "TEXT" | "JSON" | "YAML" | "XML"
  }): ExplainBuilder {
    return this.#runner().explain(options)
  }

  /**
   * Builds the SQL once. The returned function fills the `placeholder()` values and returns
   * `{ sql, params }`.
   *
   * @example
   * ```ts
   * const sync = db.mergeInto("users")
   *   .using("posts", ({ users, posts }) => posts.userId.eq(users.id))
   *   .whenMatched()
   *   .update({ active: true })
   *   .toCompiled()
   * sync({})
   * // MERGE INTO "users" USING "posts" AS "posts" ON ("posts"."userId" = "users"."id")
   * //   WHEN MATCHED THEN UPDATE SET "active" = $1
   * // params: [true]
   * ```
   */
  toCompiled<P extends Record<string, unknown> = Record<string, unknown>>(): CompiledQueryFn<P, O> {
    return this.#runner().toCompiled<P>()
  }

  [BATCH](): BatchEntry<WriteOutcome<O, ExecuteResult>> {
    return batchEntry(this.#ctx, this.#node(), { rowSchema: this.#state.rowSchema })
  }

  #runner(): Runner<O> {
    return new Runner<O>(this.#ctx, () => new Draft(this.#node()), this.#state.rowSchema)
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

  /**
   * Ends the branch: the matched target row is updated.
   *
   * @example
   * ```ts
   * db.mergeInto("users")
   *   .using("posts", ({ users, posts }) => posts.userId.eq(users.id))
   *   .whenMatched()
   *   .update({ active: true })
   *   .toSQL()
   * // MERGE INTO "users" USING "posts" AS "posts" ON ("posts"."userId" = "users"."id")
   * //   WHEN MATCHED THEN UPDATE SET "active" = $1
   * // params: [true]
   * ```
   */
  update(
    set: UpdateRow<DB[T]> | ((tables: Tables<Merge<TS, SS>>) => UpdateRow<DB[T]>),
  ): MergeBuilder<DB, T, TS, SS, Dia, O> {
    return this.#done(
      "update",
      assignments(set, this.#tables, ".whenMatched().update", this.#write),
    ) as MergeBuilder<DB, T, TS, SS, Dia, O>
  }

  /**
   * Ends the branch: the matched target row is deleted.
   *
   * @example
   * ```ts
   * db.mergeInto("users")
   *   .using("posts", ({ users, posts }) => posts.userId.eq(users.id))
   *   .whenMatched()
   *   .delete()
   *   .toSQL()
   * // MERGE INTO "users" USING "posts" AS "posts" ON ("posts"."userId" = "users"."id")
   * //   WHEN MATCHED THEN DELETE
   * ```
   */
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

  /**
   * Ends the branch: a target row with no source row is updated.
   *
   * @example
   * ```ts
   * db.mergeInto("users")
   *   .using("posts", ({ users, posts }) => posts.userId.eq(users.id))
   *   .whenNotMatchedBySource()
   *   .update({ active: false })
   *   .toSQL()
   * // MERGE INTO "users" USING "posts" AS "posts" ON ("posts"."userId" = "users"."id")
   * //   WHEN NOT MATCHED BY SOURCE THEN UPDATE SET "active" = $1
   * // params: [false]
   * ```
   */
  update(
    set: UpdateRow<DB[T]> | ((tables: Tables<TS>) => UpdateRow<DB[T]>),
  ): MergeBuilder<DB, T, TS, SS, Dia, O> {
    return this.#done(
      "update",
      assignments(set, this.#tables, ".whenNotMatchedBySource().update", this.#write),
    ) as MergeBuilder<DB, T, TS, SS, Dia, O>
  }

  /**
   * Ends the branch: a target row with no source row is deleted.
   *
   * @example
   * ```ts
   * db.mergeInto("users")
   *   .using("posts", ({ users, posts }) => posts.userId.eq(users.id))
   *   .whenNotMatchedBySource()
   *   .delete()
   *   .toSQL()
   * // MERGE INTO "users" USING "posts" AS "posts" ON ("posts"."userId" = "users"."id")
   * //   WHEN NOT MATCHED BY SOURCE THEN DELETE
   * ```
   */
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

  /**
   * Ends the branch: a source row with no target row is inserted. The callback gets the
   * source scope.
   *
   * @example
   * ```ts
   * db.mergeInto("users")
   *   .using("posts", ({ users, posts }) => posts.userId.eq(users.id))
   *   .whenNotMatched()
   *   .insert(({ posts }) => ({ name: posts.title, email: posts.title }))
   *   .toSQL()
   * // MERGE INTO "users" USING "posts" AS "posts" ON ("posts"."userId" = "users"."id")
   * //   WHEN NOT MATCHED THEN INSERT ("name", "email") VALUES ("posts"."title",
   * //   "posts"."title")
   * ```
   */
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
