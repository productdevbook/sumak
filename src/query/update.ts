import type {
  CTENode,
  ExpressionNode,
  JoinNode,
  OrderByNode,
  SoftDeleteMode,
  TableRefNode,
  UpdateNode,
  SourceNode,
} from "../ast/nodes.ts"
import { unwrapPredicate } from "../ast/typed-expression.ts"
import type { CompiledQueryFn, PlaceholderMarker } from "../builder/compiled.ts"
import type { ExplainBuilder } from "../builder/explain.ts"
import type { Supports } from "../dialect/features.ts"
import type { OneOptions, RunOptions, StreamOptions } from "../driver/execute.ts"
import { assertStandardSchema } from "../driver/row-validation.ts"
import { assertLabel } from "../driver/statement.ts"
import type { ExecuteResult } from "../driver/types.ts"
import { EmptyQueryError, ConflictingClausesError, InvalidQueryError } from "../errors.ts"
import type { Problem } from "../problem.ts"
import type { StandardSchemaOutput, StandardSchemaV1 } from "../schema/standard-schema.ts"
import type { SelectRow } from "../schema/types.ts"
import type { CompiledQuery, SQLDialect } from "../types.ts"
import { parseTableRef } from "../utils/table-ref.ts"
import { BATCH, batchEntry } from "./batch-item.ts"
import type { BatchEntry, WriteOutcome } from "./batch-item.ts"
import { Draft } from "./draft.ts"
import type { Aliased, ExpressionLike, RowSource } from "./expression.ts"
import { OrderTerm, assertOrderColumn, orderNode } from "./expression.ts"
import type { AnyOf, Gate, In, Needs } from "./gate.ts"
import type { ScopeRef, ScopeSource } from "./known-columns.ts"
import { assertColumnNames, writeSources } from "./known-columns.ts"
import { rowCountNode } from "./row-count.ts"
import type { Narrowed, Narrowing, NotNullRow } from "./row-types.ts"
import type { Merge, NullRow, Tables, TypeOfColumn, UniqueName } from "./scope.ts"
import { SharedScope, tableProxies } from "./scope.ts"
import type { DerivedTable, TableAlias } from "./select.ts"
import type { Equalities } from "./where-eq.ts"
import { equalities } from "./where-eq.ts"
import type {
  AliasedFields,
  Base,
  FieldTypes,
  NoReturning,
  Ordering,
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
  orderingsOf,
  hasThunks,
  mergeAssignments,
  onUpdateAssignments,
  predicateOf,
  starNode,
  furtherSource,
  primaryKeyOf,
  qualifyReturning,
  sourceOf,
  unqualifyStatement,
  writeTarget,
} from "./write.ts"

type Row<DB, T extends keyof DB & string> = SelectRow<DB, T>

type Joined<S, A extends string, R> = Merge<S, { [K in A]: R }>

type CanReturn<D extends SQLDialect> = AnyOf<Supports<D, "RETURNING_UPDATE">, In<D, "mssql">>

type JoinGate<D extends SQLDialect, HasFrom extends boolean> = true extends In<D, "mysql"> | HasFrom
  ? unknown
  : Problem<`UPDATE ... JOIN on ${D} needs .from(table) first`>

export interface UpdateState {
  readonly rowSchema?: StandardSchemaV1 | undefined
  readonly table: TableRefNode
  readonly alias: string
  readonly aliases: readonly string[]
  readonly set: readonly { column: string; value: ExpressionNode }[]
  readonly where: ExpressionNode | undefined
  readonly from: SourceNode | undefined
  readonly joins: readonly JoinNode[]
  readonly orderBy: readonly OrderByNode[]
  readonly limit: ExpressionNode | undefined
  readonly returning: readonly ExpressionNode[]
  readonly ctes: readonly CTENode[]
  readonly softDeleteMode: SoftDeleteMode | undefined
  readonly allRows: boolean
  readonly label?: string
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
  #built: Draft<UpdateNode> | undefined
  #scope: SharedScope | undefined

  /** @internal use `WriteRoot.update()` */
  constructor(ctx: WriteContext, state: UpdateState) {
    this.#ctx = ctx
    this.#state = state
  }

  #next<S2 = S, O2 = O, F2 extends boolean = HasFrom>(
    patch: Partial<UpdateState>,
  ): UpdateBuilder<DB, T, S2, Dia, O2, F2> {
    const st = this.#state
    const state = { ...st, ...patch }
    const next = new UpdateBuilder<DB, T, S2, Dia, O2, F2>(this.#ctx, state)
    if (state.from === st.from && state.joins === st.joins && state.ctes === st.ctes) {
      next.#scope = this.#shared()
    }
    return next
  }

  #shared(): SharedScope {
    return (this.#scope ??= new SharedScope(() => this.#read()))
  }

  #sources(): readonly ScopeSource[] {
    return this.#shared().sources
  }

  #read(extra?: ScopeRef): ScopeSource[] {
    const { table, from, joins, ctes } = this.#state
    const read = [from, ...joins.map((j) => j.table), extra]
    return writeSources(table, read, this.#ctx.schema, ctes)
  }

  #tables(extra?: ScopeRef): () => unknown {
    return () => (extra === undefined ? this.#shared().tables : tableProxies(this.#read(extra)))
  }

  /**
   * Sets the columns to change: an object, or a callback that gets the scope to compute from
   * other columns. Several calls merge.
   *
   * @example
   * ```ts
   * db.update("users")
   *   .set(({ users }) => ({ age: users.age.add(1) }))
   *   .where(({ users }) => users.id.eq(1))
   *   .toSQL()
   * // UPDATE "users" SET "age" = ("age" + $1) WHERE ("id" = $2)
   * // params: [1, 1]
   * ```
   */
  set(
    values: UpdateRow<DB[T]> | ((tables: Tables<S>) => UpdateRow<DB[T]>),
  ): UpdateBuilder<DB, T, S, Dia, O, HasFrom> {
    const added = assignments(
      values,
      this.#tables(),
      ".set",
      writeTarget(this.#ctx, this.#state.table),
    )
    return this.#next({ set: mergeAssignments(this.#state.set, added) })
  }

  /**
   * Adds a condition; several calls are joined with AND. An UPDATE needs `where()` or
   * `allRows()`.
   *
   * @example
   * ```ts
   * db.update("users").set({ active: false }).where(({ users }) => users.id.eq(1)).toSQL()
   * // UPDATE "users" SET "active" = $1 WHERE ("id" = $2)
   * // params: [false, 1]
   * ```
   */
  where(predicate: Predicate<S>): UpdateBuilder<DB, T, S, Dia, O, HasFrom> {
    const node = predicateOf(predicate, ".where", this.#tables(), unwrapPredicate)
    return this.#next({ where: and(this.#state.where, "AND", node) })
  }

  /**
   * Adds an equality for every key of the object; `null` means `IS NULL`. The keys are columns
   * of the updated table. A key that is `undefined` throws.
   *
   * The keys choose the columns, so write them yourself: an object from a request would let the
   * caller choose what to filter by.
   *
   * @example
   * ```ts
   * db.update("users").set({ active: false }).whereEq({ id: 1 }).toSQL()
   * // UPDATE "users" SET "active" = $1 WHERE ("id" = $2)
   * // params: [false, 1]
   * ```
   */
  whereEq(values: Equalities<Row<DB, T>>): UpdateBuilder<DB, T, S, Dia, O, HasFrom> {
    return this.where(equalities(values, this.#sources()[0]!))
  }

  /**
   * Updates every row on purpose. An UPDATE with neither `where()` nor `allRows()` throws
   * `AllRowsError`.
   *
   * @example
   * ```ts
   * db.update("users").set({ active: false }).allRows().toSQL()
   * // UPDATE "users" SET "active" = $1
   * // params: [false]
   * ```
   */
  allRows(): UpdateBuilder<DB, T, S, Dia, O, HasFrom> {
    return this.#next({ allRows: true })
  }

  /**
   * Lets the update reach soft-deleted rows. With the `softDelete` plugin it otherwise adds
   * `deletedAt IS NULL`.
   *
   * @example
   * ```ts
   * softDeleteDb.update("users")
   *   .set({ active: false })
   *   .where(({ users }) => users.id.eq(1))
   *   .includeDeleted()
   *   .toSQL()
   * // UPDATE "users" SET "active" = $1 WHERE ("id" = $2)
   * // params: [false, 1]
   * ```
   */
  includeDeleted(): UpdateBuilder<DB, T, S, Dia, O, HasFrom> {
    return this.#next({ softDeleteMode: "include" })
  }

  /**
   * Limits the update to soft-deleted rows.
   *
   * @example
   * ```ts
   * softDeleteDb.update("users")
   *   .set({ active: true })
   *   .where(({ users }) => users.id.eq(1))
   *   .onlyDeleted()
   *   .toSQL()
   * // UPDATE "users" SET "active" = $1 WHERE (("id" = $2) AND ("deletedAt" IS NOT NULL))
   * // params: [true, 1]
   * ```
   */
  onlyDeleted(): UpdateBuilder<DB, T, S, Dia, O, HasFrom> {
    return this.#next({ softDeleteMode: "only" })
  }

  /**
   * Adds a source to read in `SET` and `WHERE`: a table, `db.values()` or a query named with
   * `.as()`. Call it again for another source. PostgreSQL, SQLite and SQL Server print `UPDATE ...
   * FROM`, MySQL and MariaDB a `CROSS JOIN`; the join condition goes in `where()`.
   *
   * @example
   * ```ts
   * db.update("users")
   *   .set({ active: false })
   *   .from("posts")
   *   .where(({ users, posts }) => posts.userId.eq(users.id))
   *   .toSQL()
   * // UPDATE "users" SET "active" = $1 FROM "posts" WHERE ("posts"."userId" =
   * //   "users"."id")
   * // params: [false]
   *
   * db.update("users")
   *   .from(db.values("v", [{ id: 1, name: "Ada" }], { cast: { id: "integer" } }))
   *   .set(({ v }) => ({ name: v.name }))
   *   .where(({ users, v }) => v.id.eq(users.id))
   *   .toSQL()
   * // UPDATE "users" SET "name" = "v"."name" FROM (VALUES (CAST($1 AS integer), $2)) AS
   * //   "v" ("id", "name") WHERE ("v"."id" = "users"."id")
   * // params: [1, "Ada"]
   * ```
   */
  from<N extends keyof DB & string>(
    table: N,
  ): UpdateBuilder<DB, T, Joined<S, TableAlias<N>, Row<DB, N>>, Dia, O, true>
  from<N extends keyof DB & string, A extends string>(
    table: N,
    alias: Exclude<A, keyof S>,
  ): UpdateBuilder<DB, T, Joined<S, A, Row<DB, N>>, Dia, O, true>
  from<A extends string, R>(
    source: DerivedTable<Exclude<A, keyof S>, R>,
  ): UpdateBuilder<DB, T, Joined<S, A, R>, Dia, O, true>
  from(table: unknown, alias?: string): unknown {
    const st = this.#state
    const { node, name } = sourceOf(table, alias, st.aliases, "from")
    const aliases = [...st.aliases, name]
    return st.from === undefined
      ? this.#next({ from: node, aliases })
      : this.#next({ joins: [...st.joins, furtherSource(node)], aliases })
  }

  /**
   * Joins a table into the update. On MySQL it follows `update()`; on the other dialects
   * call `from()` first.
   *
   * @example
   * ```ts
   * mysqlDb.update("users")
   *   .innerJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
   *   .set({ active: false })
   *   .where(({ posts }) => posts.published.eq(false))
   *   .toSQL()
   * // MySQL: UPDATE `users` INNER JOIN `posts` ON (`posts`.`userId` = `users`.`id`) SET
   * //   `users`.`active` = ? WHERE (`posts`.`published` = ?)
   * // params: [false, false]
   * ```
   */
  innerJoin<N extends Exclude<keyof DB & string, keyof S>>(
    this: JoinGate<Dia, HasFrom>,
    table: N,
    on: (tables: Tables<Joined<S, TableAlias<N>, Row<DB, N>>>) => ExpressionLike<boolean | null>,
  ): UpdateBuilder<DB, T, Joined<S, TableAlias<N>, Row<DB, N>>, Dia, O, HasFrom>
  innerJoin<N extends keyof DB & string, A extends string>(
    this: JoinGate<Dia, HasFrom>,
    table: N,
    alias: Exclude<A, keyof S>,
    on: (tables: Tables<Joined<S, A, Row<DB, N>>>) => ExpressionLike<boolean | null>,
  ): UpdateBuilder<DB, T, Joined<S, A, Row<DB, N>>, Dia, O, HasFrom>
  innerJoin(this: unknown, ...args: unknown[]): unknown {
    return (this as UpdateBuilder<DB, T, S, Dia, O, HasFrom>).#join("INNER", args)
  }

  /**
   * Left-joins a table into the update. On MySQL it follows `update()`; on the other
   * dialects call `from()` first.
   *
   * @example
   * ```ts
   * mysqlDb.update("users")
   *   .leftJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
   *   .set({ active: false })
   *   .where(({ posts }) => posts.id.isNull())
   *   .toSQL()
   * // MySQL: UPDATE `users` LEFT JOIN `posts` ON (`posts`.`userId` = `users`.`id`) SET
   * //   `users`.`active` = ? WHERE (`posts`.`id` IS NULL)
   * // params: [false]
   * ```
   */
  leftJoin<N extends Exclude<keyof DB & string, keyof S>>(
    this: JoinGate<Dia, HasFrom>,
    table: N,
    on: (tables: Tables<Joined<S, TableAlias<N>, Row<DB, N>>>) => ExpressionLike<boolean | null>,
  ): UpdateBuilder<DB, T, Joined<S, TableAlias<N>, NullRow<Row<DB, N>>>, Dia, O, HasFrom>
  leftJoin<N extends keyof DB & string, A extends string>(
    this: JoinGate<Dia, HasFrom>,
    table: N,
    alias: Exclude<A, keyof S>,
    on: (tables: Tables<Joined<S, A, Row<DB, N>>>) => ExpressionLike<boolean | null>,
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

  /**
   * Orders the rows an update with a `limit()` reaches. PostgreSQL needs a
   * primary key in the schema; there and on SQL Server a `limit()` must follow.
   *
   * @example
   * ```ts
   * mysqlDb.update("users")
   *   .set({ active: false })
   *   .allRows()
   *   .orderBy("age")
   *   .limit(10)
   *   .toSQL()
   * // MySQL: UPDATE `users` SET `active` = ? ORDER BY `age` ASC LIMIT ?
   * // params: [false, 10]
   * ```
   */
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
    if (typeof by === "string") {
      assertOrderColumn(by)
      assertColumnNames([by], self.#sources())
    }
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

  /**
   * Limits how many rows the update changes. PostgreSQL needs a
   * primary key in the schema; there and on SQL Server a `limit()` must follow.
   *
   * @example
   * ```ts
   * mysqlDb.update("users").set({ active: false }).allRows().limit(10).toSQL()
   * // MySQL: UPDATE `users` SET `active` = ? LIMIT ?
   * // params: [false, 10]
   * ```
   */
  limit(
    this: Needs<Dia, "UPDATE_ORDER_LIMIT", "UPDATE ... LIMIT">,
    n: number | PlaceholderMarker,
  ): UpdateBuilder<DB, T, S, Dia, O, HasFrom>
  limit(this: unknown, n: number | PlaceholderMarker): unknown {
    return (this as UpdateBuilder<DB, T, S, Dia, O, HasFrom>).#next({
      limit: rowCountNode(n, ".limit()"),
    })
  }

  /**
   * Returns the named columns of the updated rows. It makes `many()`, `one()` and `first()`
   * available.
   *
   * @example
   * ```ts
   * db.update("users")
   *   .set({ active: false })
   *   .where(({ users }) => users.id.eq(1))
   *   .returning("id", "active")
   *   .toSQL()
   * // UPDATE "users" SET "active" = $1 WHERE ("id" = $2) RETURNING "id", "active"
   * // params: [false, 1]
   * ```
   */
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
    const nodes = fieldNodes(args, "returning", () => self.#sources())
    return self.#next({ returning: [...self.#state.returning, ...nodes] })
  }

  /**
   * Returns every column of the updated rows.
   *
   * @example
   * ```ts
   * db.update("users")
   *   .set({ active: false })
   *   .where(({ users }) => users.id.eq(1))
   *   .returningAll()
   *   .toSQL()
   * // UPDATE "users" SET "active" = $1 WHERE ("id" = $2) RETURNING *
   * // params: [false, 1]
   * ```
   */
  returningAll(
    this: Gate<Dia, CanReturn<Dia>, "RETURNING">,
  ): UpdateBuilder<DB, T, S, Dia, Merge<Base<O>, Row<DB, T>>, HasFrom>
  returningAll(this: unknown): unknown {
    const self = this as UpdateBuilder<DB, T, S, Dia, O, HasFrom>
    return self.#next({ returning: [...self.#state.returning, starNode(self.#state.alias)] })
  }

  /**
   * Adds a common table expression to the statement.
   *
   * @example
   * ```ts
   * db.update("users")
   *   .with("authors", db.selectFrom("posts").select("userId"))
   *   .set({ active: true })
   *   .where(({ users }) => users.id.eq(1))
   *   .toSQL()
   * // WITH "authors" AS (SELECT "userId" FROM "posts") UPDATE "users" SET "active" = $1
   * //   WHERE ("id" = $2)
   * // params: [true, 1]
   * ```
   */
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

  /**
   * Passes the builder to `fn` and returns what `fn` returns. Use it to keep a reusable
   * piece of a query in a function.
   *
   * @example
   * ```ts
   * db.update("users")
   *   .set({ active: false })
   *   .$call((q) => q.where(({ users }) => users.id.eq(1)))
   *   .toSQL()
   * // UPDATE "users" SET "active" = $1 WHERE ("id" = $2)
   * // params: [false, 1]
   * ```
   */
  $call<R>(fn: (query: UpdateBuilder<DB, T, S, Dia, O, HasFrom>) => R): R {
    return fn(this)
  }

  /**
   * Applies `apply` only when `condition` is true.
   *
   * @example
   * ```ts
   * db.update("users")
   *   .set({ active: false })
   *   .where(({ users }) => users.id.eq(1))
   *   .$if(true, (q) => q.where(({ users }) => users.age.gte(18)))
   *   .toSQL()
   * // UPDATE "users" SET "active" = $1 WHERE (("id" = $2) AND ("age" >= $3))
   * // params: [false, 1, 18]
   * ```
   */
  $if(
    condition: boolean,
    apply: (
      query: UpdateBuilder<DB, T, S, Dia, O, HasFrom>,
    ) => UpdateBuilder<DB, T, S, Dia, O, HasFrom>,
  ): UpdateBuilder<DB, T, S, Dia, O, HasFrom> {
    return condition ? apply(this) : this
  }

  /**
   * Names the statement in query events, logs and spans. `toSQL()` does not change; with
   * `sumak({ sqlComments: true })` the text sent starts with `/* label=... *\/`. The run option
   * `label` wins over it. Use fixed names written in the code, never a value from a request.
   *
   * @example
   * ```ts
   * db.update("users")
   *   .set({ active: false })
   *   .where(({ users }) => users.id.eq(1))
   *   .label("users.deactivate")
   *   .toSQL()
   * // UPDATE "users" SET "active" = $1 WHERE ("id" = $2)
   * // params: [false, 1]
   * ```
   */
  label(name: string): UpdateBuilder<DB, T, S, Dia, O, HasFrom> {
    return this.#next({ label: assertLabel(name) })
  }

  /**
   * Returns the frozen statement node. `db.compile(node)` prints it.
   *
   * @example
   * ```ts
   * const node = db.update("users")
   *   .set({ active: false })
   *   .where(({ users }) => users.id.eq(1))
   *   .build()
   * db.compile(node)
   * // UPDATE "users" SET "active" = $1 WHERE ("id" = $2)
   * // params: [false, 1]
   * ```
   */
  build(): UpdateNode {
    return deepFreeze(this.#node())
  }

  /** The statement before it is frozen, for what no code outside sumak sees. */
  #node(): UpdateNode {
    return this.#draft().node
  }

  #draft(): Draft<UpdateNode> {
    if (this.#built) return this.#built
    const st = this.#state
    if (st.set.length === 0) {
      throw new EmptyQueryError("The UPDATE sets no column: call .set({ ... }).")
    }
    if (st.joins.length > 0 && st.from === undefined && this.#ctx.dialect.name !== "mysql") {
      throw new InvalidQueryError(
        `UPDATE ... JOIN on ${this.#ctx.dialect.name} needs .from(table) first.`,
      )
    }
    if ((st.orderBy.length > 0 || st.limit) && (st.joins.length > 0 || st.from)) {
      throw new ConflictingClausesError(
        "UPDATE ... ORDER BY / LIMIT cannot be combined with joins or FROM.",
      )
    }
    const target = writeTarget(this.#ctx, st.table)
    const sources = [...(st.from ? [st.from] : []), ...st.joins.map((j) => j.table)]
    const node: UpdateNode = {
      type: "update",
      table: st.table,
      set: [
        ...st.set,
        ...onUpdateAssignments(
          target,
          st.set.map((s) => s.column),
        ),
      ],
      returning: qualifyReturning(this.#ctx, st.table, st.returning, sources),
      joins: [...st.joins],
      ctes: [...st.ctes],
    }
    if (st.where) node.where = st.where
    if (st.allRows) node.allRows = true
    if (st.label !== undefined) node.label = st.label
    if (st.from) node.from = st.from
    if (st.orderBy.length > 0) node.orderBy = [...st.orderBy]
    if (st.limit) {
      node.limit = st.limit
      if (target) node.primaryKey = primaryKeyOf(target)
    }
    if (st.softDeleteMode) node.softDeleteMode = st.softDeleteMode
    const draft =
      st.aliases.length === 1 ? new Draft(node, st.alias, unqualifyStatement) : new Draft(node)
    if (!hasThunks(target, "onUpdateFn")) this.#built = draft
    return draft
  }

  /**
   * Compiles the statement to `{ sql, params }`. Nothing is sent to the database. `pretty` puts
   * each clause on a line of its own.
   *
   * @example
   * ```ts
   * db.update("users").set({ active: false }).where(({ users }) => users.id.eq(1)).toSQL()
   * // UPDATE "users" SET "active" = $1 WHERE ("id" = $2)
   * // params: [false, 1]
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
   * db.update("users").set({ active: false }).where(({ users }) => users.id.eq(1)).toDebugSQL()
   * // UPDATE "users" SET "active" = FALSE WHERE ("id" = 1)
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
   * const { affected } = await db.update("users")
   *   .set({ active: false })
   *   .where(({ users }) => users.id.eq(1))
   *   .exec()
   * // UPDATE "users" SET "active" = $1 WHERE ("id" = $2)
   * // params: [false, 1]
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
   * const rows = await db.update("users")
   *   .set({ active: false })
   *   .where(({ users }) => users.id.eq(1))
   *   .returning("id", "age")
   *   .validateWith(z.object({ id: z.number(), age: z.number().nullable() }))
   *   .many()
   * // UPDATE "users" SET "active" = $1 WHERE ("id" = $2) RETURNING "id", "age"
   * // params: [false, 1]
   * ```
   */
  validateWith<V extends StandardSchemaV1>(
    this: Returned<O>,
    schema: V,
  ): UpdateBuilder<DB, T, S, Dia, StandardSchemaOutput<V>, HasFrom>
  validateWith(this: unknown, schema: StandardSchemaV1): unknown {
    assertStandardSchema(schema)
    return (this as UpdateBuilder<DB, T, S, Dia, O, HasFrom>).#next({ rowSchema: schema })
  }

  /**
   * Gives the named columns of the row a narrower type. Types only: the statement is the same and
   * nothing is checked at run time, so a wrong type here is a wrong row there. A type that does not
   * fit the current one is a type error.
   *
   * @example
   * ```ts
   * db.update("users")
   *   .set({ active: false })
   *   .where(({ users }) => users.id.eq(1))
   *   .returning("id", "age")
   *   .$narrowType<{ age: 18 | 21 }>()
   *   .toSQL()
   * // UPDATE "users" SET "active" = $1 WHERE ("id" = $2) RETURNING "id", "age"
   * // params: [false, 1]
   * ```
   */
  $narrowType<N extends Narrowing<O, N>>(
    this: Returned<O>,
  ): UpdateBuilder<DB, T, S, Dia, Narrowed<O, N>, HasFrom>
  $narrowType(this: unknown): unknown {
    return this
  }

  /**
   * Takes `null` out of the named columns. Types only: nothing is checked at run time.
   *
   * @example
   * ```ts
   * db.update("users")
   *   .set({ active: false })
   *   .where(({ users }) => users.id.eq(1))
   *   .returning("id", "age")
   *   .$notNull<"age">()
   *   .toSQL()
   * // UPDATE "users" SET "active" = $1 WHERE ("id" = $2) RETURNING "id", "age"
   * // params: [false, 1]
   * ```
   */
  $notNull<K extends keyof O>(
    this: Returned<O>,
  ): UpdateBuilder<DB, T, S, Dia, NotNullRow<O, K>, HasFrom>
  $notNull(this: unknown): unknown {
    return this
  }

  /**
   * Replaces the row type. Types only: nothing is checked at run time, and any type is accepted.
   *
   * @example
   * ```ts
   * db.update("users")
   *   .set({ active: false })
   *   .where(({ users }) => users.id.eq(1))
   *   .returning("id", "age")
   *   .$castTo<{ id: number; age: number }>()
   *   .toSQL()
   * // UPDATE "users" SET "active" = $1 WHERE ("id" = $2) RETURNING "id", "age"
   * // params: [false, 1]
   * ```
   */
  $castTo<R>(this: Returned<O>): UpdateBuilder<DB, T, S, Dia, R, HasFrom>
  $castTo(this: unknown): unknown {
    return this
  }

  /**
   * Runs the statement and returns every row it returns. Needs `.returning(...)` first:
   * without it the call is a type error, and a JavaScript caller gets `NoReturningError`.
   *
   * @example
   * ```ts
   * const rows = await db.update("users")
   *   .set({ active: false })
   *   .where(({ users }) => users.id.eq(1))
   *   .returning("id")
   *   .many()
   * // UPDATE "users" SET "active" = $1 WHERE ("id" = $2) RETURNING "id"
   * // params: [false, 1]
   * ```
   */
  many(this: Returned<O>, options?: RunOptions): Promise<O[]>
  many(this: unknown, options?: RunOptions): unknown {
    return (this as UpdateBuilder<DB, T, S, Dia, O, HasFrom>).#runner().many(options)
  }

  /**
   * Runs the statement and returns the one row it must return: `NotFoundError` for none,
   * `TooManyRowsError` for more. Needs `.returning(...)` first.
   *
   * @example
   * ```ts
   * const row = await db.update("users")
   *   .set({ active: false })
   *   .where(({ users }) => users.id.eq(1))
   *   .returning("id")
   *   .one()
   * // UPDATE "users" SET "active" = $1 WHERE ("id" = $2) RETURNING "id"
   * // params: [false, 1]
   * ```
   */
  one(this: Returned<O>, options?: OneOptions): Promise<O>
  one(this: unknown, options?: OneOptions): unknown {
    return (this as UpdateBuilder<DB, T, S, Dia, O, HasFrom>).#runner().one(options)
  }

  /**
   * Runs the statement and returns its first row, or `null`. Needs `.returning(...)` first.
   *
   * @example
   * ```ts
   * const row = await db.update("users")
   *   .set({ active: false })
   *   .where(({ users }) => users.id.eq(1))
   *   .returning("id")
   *   .first()
   * // UPDATE "users" SET "active" = $1 WHERE ("id" = $2) RETURNING "id"
   * // params: [false, 1]
   * ```
   */
  first(this: Returned<O>, options?: RunOptions): Promise<O | null>
  first(this: unknown, options?: RunOptions): unknown {
    return (this as UpdateBuilder<DB, T, S, Dia, O, HasFrom>).#runner().first(options)
  }

  /**
   * Runs the statement and yields the rows it returns one at a time. Needs `.returning(...)`
   * first and a driver that can stream. Read the stream to its end: a `break` stops the statement,
   * and outside a transaction what it had written may be undone or kept.
   *
   * @example
   * ```ts
   * const rows = db.update("users")
   *   .set({ active: false })
   *   .where(({ users }) => users.id.eq(1))
   *   .returning("id")
   *   .stream()
   * for await (const row of rows) console.log(row)
   * // UPDATE "users" SET "active" = $1 WHERE ("id" = $2) RETURNING "id"
   * // params: [false, 1]
   * ```
   */
  stream(this: Returned<O>, options?: StreamOptions): AsyncIterable<O>
  stream(this: unknown, options?: StreamOptions): unknown {
    return (this as UpdateBuilder<DB, T, S, Dia, O, HasFrom>).#runner().stream(options)
  }

  /**
   * Returns an `EXPLAIN` of the statement.
   *
   * @example
   * ```ts
   * db.update("users")
   *   .set({ active: false })
   *   .where(({ users }) => users.id.eq(1))
   *   .explain()
   *   .toSQL()
   * // EXPLAIN UPDATE "users" SET "active" = $1 WHERE ("id" = $2)
   * // params: [false, 1]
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
   * const deactivate = db.update("users")
   *   .set({ active: false })
   *   .where(({ users }) => users.id.eq(placeholder("id")))
   *   .toCompiled<{ id: number }>()
   * deactivate({ id: 1 })
   * // UPDATE "users" SET "active" = $1 WHERE ("id" = $2)
   * ```
   */
  toCompiled<P extends Record<string, unknown> = Record<string, unknown>>(): CompiledQueryFn<P, O> {
    return this.#runner().toCompiled<P>()
  }

  [BATCH](): BatchEntry<WriteOutcome<O, ExecuteResult>> {
    return batchEntry(this.#ctx, this.#node(), { rowSchema: this.#state.rowSchema })
  }

  #runner(): Runner<O> {
    return new Runner<O>(this.#ctx, () => this.#draft(), this.#state.rowSchema)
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
