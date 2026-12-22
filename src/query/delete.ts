import type {
  CTENode,
  DeleteNode,
  ExpressionNode,
  JoinNode,
  OrderByNode,
  TableRefNode,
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
import { ConflictingClausesError } from "../errors.ts"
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
  furtherSource,
  primaryKeyOf,
  qualifyReturning,
  sourceOf,
  writeTarget,
  unqualifyStatement,
} from "./write.ts"

type Row<DB, T extends keyof DB & string> = SelectRow<DB, T>

type Joined<S, A extends string, R> = Merge<S, { [K in A]: R }>

type CanReturn<D extends SQLDialect> = AnyOf<Supports<D, "RETURNING_DELETE">, In<D, "mssql">>

export interface DeleteState {
  readonly rowSchema?: StandardSchemaV1 | undefined
  readonly table: TableRefNode
  readonly alias: string
  readonly aliases: readonly string[]
  readonly where: ExpressionNode | undefined
  readonly using: SourceNode | undefined
  readonly joins: readonly JoinNode[]
  readonly orderBy: readonly OrderByNode[]
  readonly limit: ExpressionNode | undefined
  readonly returning: readonly ExpressionNode[]
  readonly ctes: readonly CTENode[]
  readonly allRows: boolean
  readonly label?: string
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
  #built: Draft<DeleteNode> | undefined
  #scope: SharedScope | undefined

  /** @internal use `WriteRoot.deleteFrom()` */
  constructor(ctx: WriteContext, state: DeleteState) {
    this.#ctx = ctx
    this.#state = state
  }

  #next<S2 = S, O2 = O>(patch: Partial<DeleteState>): DeleteBuilder<DB, T, S2, Dia, O2> {
    const st = this.#state
    const state = { ...st, ...patch }
    const next = new DeleteBuilder<DB, T, S2, Dia, O2>(this.#ctx, state)
    if (state.using === st.using && state.joins === st.joins && state.ctes === st.ctes) {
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
    const { table, using, joins, ctes } = this.#state
    const read = [using, ...joins.map((j) => j.table), extra]
    return writeSources(table, read, this.#ctx.schema, ctes)
  }

  #tables(extra?: ScopeRef): () => unknown {
    return () => (extra === undefined ? this.#shared().tables : tableProxies(this.#read(extra)))
  }

  /**
   * Adds a condition; several calls are joined with AND. A DELETE needs `where()` or
   * `allRows()`.
   *
   * @example
   * ```ts
   * db.deleteFrom("users").where(({ users }) => users.id.eq(1)).toSQL()
   * // DELETE FROM "users" WHERE ("id" = $1)
   * // params: [1]
   * ```
   */
  where(predicate: Predicate<S>): DeleteBuilder<DB, T, S, Dia, O> {
    const node = predicateOf(predicate, ".where", this.#tables(), unwrapPredicate)
    return this.#next({ where: and(this.#state.where, "AND", node) })
  }

  /**
   * Adds an equality for every key of the object; `null` means `IS NULL`. The keys are columns
   * of the table the rows are deleted from. A key that is `undefined` throws.
   *
   * The keys choose the columns, so write them yourself: an object from a request would let the
   * caller choose what to filter by.
   *
   * @example
   * ```ts
   * db.deleteFrom("users").whereEq({ id: 1 }).toSQL()
   * // DELETE FROM "users" WHERE ("id" = $1)
   * // params: [1]
   * ```
   */
  whereEq(values: Equalities<Row<DB, T>>): DeleteBuilder<DB, T, S, Dia, O> {
    return this.where(equalities(values, this.#sources()[0]!))
  }

  /**
   * Deletes every row on purpose. A DELETE with neither `where()` nor `allRows()` throws
   * `AllRowsError`.
   *
   * @example
   * ```ts
   * db.deleteFrom("users").allRows().toSQL()
   * // DELETE FROM "users"
   * ```
   */
  allRows(): DeleteBuilder<DB, T, S, Dia, O> {
    return this.#next({ allRows: true })
  }

  /**
   * Adds a source to read in `WHERE`: a table, `db.values()` or a query named with `.as()`. Call
   * it again for another source. PostgreSQL prints `DELETE ... USING`, SQLite an `EXISTS`, MySQL,
   * MariaDB and SQL Server a `CROSS JOIN`; the join condition goes in `where()`.
   *
   * @example
   * ```ts
   * db.deleteFrom("users")
   *   .using("posts")
   *   .where(({ users, posts }) => posts.userId.eq(users.id))
   *   .toSQL()
   * // DELETE FROM "users" USING "posts" WHERE ("posts"."userId" = "users"."id")
   *
   * sqliteDb.deleteFrom("users")
   *   .using("posts")
   *   .where(({ users, posts }) => posts.userId.eq(users.id))
   *   .toSQL()
   * // SQLite: DELETE FROM "users" WHERE EXISTS (SELECT 1 FROM "posts" WHERE
   * //   ("posts"."userId" = "users"."id"))
   * ```
   */
  using<N extends Exclude<keyof DB & string, keyof S>>(
    table: N,
  ): DeleteBuilder<DB, T, Joined<S, TableAlias<N>, Row<DB, N>>, Dia, O>
  using<N extends keyof DB & string, A extends string>(
    table: N,
    alias: Exclude<A, keyof S>,
  ): DeleteBuilder<DB, T, Joined<S, A, Row<DB, N>>, Dia, O>
  using<A extends string, R>(
    source: DerivedTable<Exclude<A, keyof S>, R>,
  ): DeleteBuilder<DB, T, Joined<S, A, R>, Dia, O>
  using(table: unknown, alias?: string): unknown {
    const st = this.#state
    const { node, name } = sourceOf(table, alias, st.aliases, "using")
    const aliases = [...st.aliases, name]
    return st.using === undefined
      ? this.#next({ using: node, aliases })
      : this.#next({ joins: [...st.joins, furtherSource(node)], aliases })
  }

  /**
   * Joins a table into the delete. PostgreSQL prints it as `USING` and SQLite as an `EXISTS`,
   * with the condition in `WHERE`, so name every column in it through the callback.
   *
   * @example
   * ```ts
   * mysqlDb.deleteFrom("users")
   *   .innerJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
   *   .where(({ posts }) => posts.published.eq(false))
   *   .toSQL()
   * // MySQL: DELETE `users` FROM `users` INNER JOIN `posts` ON (`posts`.`userId` =
   * //   `users`.`id`) WHERE (`posts`.`published` = ?)
   * // params: [false]
   * ```
   */
  innerJoin<N extends Exclude<keyof DB & string, keyof S>>(
    table: N,
    on: (tables: Tables<Joined<S, TableAlias<N>, Row<DB, N>>>) => ExpressionLike<boolean | null>,
  ): DeleteBuilder<DB, T, Joined<S, TableAlias<N>, Row<DB, N>>, Dia, O>
  innerJoin<N extends keyof DB & string, A extends string>(
    table: N,
    alias: Exclude<A, keyof S>,
    on: (tables: Tables<Joined<S, A, Row<DB, N>>>) => ExpressionLike<boolean | null>,
  ): DeleteBuilder<DB, T, Joined<S, A, Row<DB, N>>, Dia, O>
  innerJoin(...args: unknown[]): unknown {
    return this.#join("INNER", args)
  }

  /**
   * Left-joins a table into the delete: MySQL, MariaDB and SQL Server. The other databases have no
   * outer join in a DELETE; use `where()` with `notExists()` there.
   *
   * @example
   * ```ts
   * mysqlDb.deleteFrom("users")
   *   .leftJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
   *   .where(({ posts }) => posts.id.isNull())
   *   .toSQL()
   * // MySQL: DELETE `users` FROM `users` LEFT JOIN `posts` ON (`posts`.`userId` = `users`.`id`)
   * //   WHERE (`posts`.`id` IS NULL)
   * ```
   */
  leftJoin<N extends Exclude<keyof DB & string, keyof S>>(
    this: Gate<Dia, In<Dia, "mysql" | "mssql">, "DELETE ... LEFT JOIN">,
    table: N,
    on: (tables: Tables<Joined<S, TableAlias<N>, Row<DB, N>>>) => ExpressionLike<boolean | null>,
  ): DeleteBuilder<DB, T, Joined<S, TableAlias<N>, NullRow<Row<DB, N>>>, Dia, O>
  leftJoin<N extends keyof DB & string, A extends string>(
    this: Gate<Dia, In<Dia, "mysql" | "mssql">, "DELETE ... LEFT JOIN">,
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

  /**
   * Orders the rows a delete with a `limit()` reaches. PostgreSQL needs a
   * primary key in the schema; there and on SQL Server a `limit()` must follow.
   *
   * @example
   * ```ts
   * mysqlDb.deleteFrom("users")
   *   .where(({ users }) => users.active.eq(false))
   *   .orderBy("age")
   *   .limit(10)
   *   .toSQL()
   * // MySQL: DELETE FROM `users` WHERE (`active` = ?) ORDER BY `age` ASC LIMIT ?
   * // params: [false, 10]
   * ```
   */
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
   * Limits how many rows the delete removes. PostgreSQL needs a
   * primary key in the schema; there and on SQL Server a `limit()` must follow.
   *
   * @example
   * ```ts
   * mysqlDb.deleteFrom("users")
   *   .where(({ users }) => users.active.eq(false))
   *   .limit(10)
   *   .toSQL()
   * // MySQL: DELETE FROM `users` WHERE (`active` = ?) LIMIT ?
   * // params: [false, 10]
   * ```
   */
  limit(
    this: Needs<Dia, "UPDATE_ORDER_LIMIT", "DELETE ... LIMIT">,
    n: number | PlaceholderMarker,
  ): DeleteBuilder<DB, T, S, Dia, O>
  limit(this: unknown, n: number | PlaceholderMarker): unknown {
    return (this as DeleteBuilder<DB, T, S, Dia, O>).#next({
      limit: rowCountNode(n, ".limit()"),
    })
  }

  /**
   * Returns the named columns of the deleted rows. It makes `many()`, `one()` and `first()`
   * available.
   *
   * @example
   * ```ts
   * db.deleteFrom("users")
   *   .where(({ users }) => users.id.eq(1))
   *   .returning("id", "name")
   *   .toSQL()
   * // DELETE FROM "users" WHERE ("id" = $1) RETURNING "id", "name"
   * // params: [1]
   * ```
   */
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
    const nodes = fieldNodes(args, "returning", () => self.#sources())
    return self.#next({ returning: [...self.#state.returning, ...nodes] })
  }

  /**
   * Returns every column of the deleted rows.
   *
   * @example
   * ```ts
   * db.deleteFrom("users").where(({ users }) => users.id.eq(1)).returningAll().toSQL()
   * // DELETE FROM "users" WHERE ("id" = $1) RETURNING *
   * // params: [1]
   * ```
   */
  returningAll(
    this: Gate<Dia, CanReturn<Dia>, "RETURNING">,
  ): DeleteBuilder<DB, T, S, Dia, Merge<Base<O>, Row<DB, T>>>
  returningAll(this: unknown): unknown {
    const self = this as DeleteBuilder<DB, T, S, Dia, O>
    return self.#next({ returning: [...self.#state.returning, starNode(self.#state.alias)] })
  }

  /**
   * Adds a common table expression to the statement.
   *
   * @example
   * ```ts
   * db.deleteFrom("users")
   *   .with("authors", db.selectFrom("posts").select("userId"))
   *   .where(({ users }) => users.id.eq(1))
   *   .toSQL()
   * // WITH "authors" AS (SELECT "userId" FROM "posts") DELETE FROM "users" WHERE ("id" =
   * //   $1)
   * // params: [1]
   * ```
   */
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

  /**
   * Passes the builder to `fn` and returns what `fn` returns. Use it to keep a reusable
   * piece of a query in a function.
   *
   * @example
   * ```ts
   * db.deleteFrom("users").$call((q) => q.where(({ users }) => users.id.eq(1))).toSQL()
   * // DELETE FROM "users" WHERE ("id" = $1)
   * // params: [1]
   * ```
   */
  $call<R>(fn: (query: DeleteBuilder<DB, T, S, Dia, O>) => R): R {
    return fn(this)
  }

  /**
   * Applies `apply` only when `condition` is true.
   *
   * @example
   * ```ts
   * db.deleteFrom("users")
   *   .where(({ users }) => users.id.eq(1))
   *   .$if(true, (q) => q.where(({ users }) => users.age.gte(18)))
   *   .toSQL()
   * // DELETE FROM "users" WHERE (("id" = $1) AND ("age" >= $2))
   * // params: [1, 18]
   * ```
   */
  $if(
    condition: boolean,
    apply: (query: DeleteBuilder<DB, T, S, Dia, O>) => DeleteBuilder<DB, T, S, Dia, O>,
  ): DeleteBuilder<DB, T, S, Dia, O> {
    return condition ? apply(this) : this
  }

  /**
   * Names the statement in query events, logs and spans. `toSQL()` does not change; with
   * `sumak({ sqlComments: true })` the text sent starts with `/* label=... *\/`. The run option
   * `label` wins over it. Use fixed names written in the code, never a value from a request.
   *
   * @example
   * ```ts
   * db.deleteFrom("users").where(({ users }) => users.id.eq(1)).label("users.delete").toSQL()
   * // DELETE FROM "users" WHERE ("id" = $1)
   * // params: [1]
   * ```
   */
  label(name: string): DeleteBuilder<DB, T, S, Dia, O> {
    return this.#next({ label: assertLabel(name) })
  }

  /**
   * Returns the frozen statement node. `db.compile(node)` prints it.
   *
   * @example
   * ```ts
   * const node = db.deleteFrom("users").where(({ users }) => users.id.eq(1)).build()
   * db.compile(node)
   * // DELETE FROM "users" WHERE ("id" = $1)
   * // params: [1]
   * ```
   */
  build(): DeleteNode {
    return deepFreeze(this.#node())
  }

  /** The statement before it is frozen, for what no code outside sumak sees. */
  #node(): DeleteNode {
    return this.#draft().node
  }

  #draft(): Draft<DeleteNode> {
    if (this.#built) return this.#built
    const st = this.#state
    const target = writeTarget(this.#ctx, st.table)
    const sources = [...(st.using ? [st.using] : []), ...st.joins.map((j) => j.table)]
    const node: DeleteNode = {
      type: "delete",
      table: st.table,
      returning: qualifyReturning(this.#ctx, st.table, st.returning, sources),
      ctes: [...st.ctes],
      joins: [...st.joins],
    }
    if (st.where) node.where = st.where
    if (st.allRows) node.allRows = true
    if (st.label !== undefined) node.label = st.label
    if (st.using) node.using = st.using
    if (st.orderBy.length > 0 || st.limit) {
      if (st.joins.length > 0 || st.using) {
        throw new ConflictingClausesError(
          "DELETE ... ORDER BY / LIMIT cannot be combined with joins or USING.",
        )
      }
      if (st.orderBy.length > 0) node.orderBy = [...st.orderBy]
      if (st.limit) {
        node.limit = st.limit
        if (target) node.primaryKey = primaryKeyOf(target)
      }
    }
    this.#built =
      st.aliases.length === 1 ? new Draft(node, st.alias, unqualifyStatement) : new Draft(node)
    return this.#built
  }

  /**
   * Compiles the statement to `{ sql, params }`. Nothing is sent to the database. `pretty` puts
   * each clause on a line of its own.
   *
   * @example
   * ```ts
   * db.deleteFrom("users").where(({ users }) => users.id.eq(1)).toSQL()
   * // DELETE FROM "users" WHERE ("id" = $1)
   * // params: [1]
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
   * db.deleteFrom("users").where(({ users }) => users.id.eq(1)).toDebugSQL()
   * // DELETE FROM "users" WHERE ("id" = 1)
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
   * const { affected } = await db.deleteFrom("users")
   *   .where(({ users }) => users.id.eq(1))
   *   .exec()
   * // DELETE FROM "users" WHERE ("id" = $1)
   * // params: [1]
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
   * const rows = await db.deleteFrom("users")
   *   .where(({ users }) => users.id.eq(1))
   *   .returning("id", "age")
   *   .validateWith(z.object({ id: z.number(), age: z.number().nullable() }))
   *   .many()
   * // DELETE FROM "users" WHERE ("id" = $1) RETURNING "id", "age"
   * // params: [1]
   * ```
   */
  validateWith<V extends StandardSchemaV1>(
    this: Returned<O>,
    schema: V,
  ): DeleteBuilder<DB, T, S, Dia, StandardSchemaOutput<V>>
  validateWith(this: unknown, schema: StandardSchemaV1): unknown {
    assertStandardSchema(schema)
    return (this as DeleteBuilder<DB, T, S, Dia, O>).#next({ rowSchema: schema })
  }

  /**
   * Gives the named columns of the row a narrower type. Types only: the statement is the same and
   * nothing is checked at run time, so a wrong type here is a wrong row there. A type that does not
   * fit the current one is a type error.
   *
   * @example
   * ```ts
   * db.deleteFrom("users")
   *   .where(({ users }) => users.id.eq(1))
   *   .returning("id", "age")
   *   .$narrowType<{ age: 18 | 21 }>()
   *   .toSQL()
   * // DELETE FROM "users" WHERE ("id" = $1) RETURNING "id", "age"
   * // params: [1]
   * ```
   */
  $narrowType<N extends Narrowing<O, N>>(
    this: Returned<O>,
  ): DeleteBuilder<DB, T, S, Dia, Narrowed<O, N>>
  $narrowType(this: unknown): unknown {
    return this
  }

  /**
   * Takes `null` out of the named columns. Types only: nothing is checked at run time.
   *
   * @example
   * ```ts
   * db.deleteFrom("users")
   *   .where(({ users }) => users.id.eq(1))
   *   .returning("id", "age")
   *   .$notNull<"age">()
   *   .toSQL()
   * // DELETE FROM "users" WHERE ("id" = $1) RETURNING "id", "age"
   * // params: [1]
   * ```
   */
  $notNull<K extends keyof O>(this: Returned<O>): DeleteBuilder<DB, T, S, Dia, NotNullRow<O, K>>
  $notNull(this: unknown): unknown {
    return this
  }

  /**
   * Replaces the row type. Types only: nothing is checked at run time, and any type is accepted.
   *
   * @example
   * ```ts
   * db.deleteFrom("users")
   *   .where(({ users }) => users.id.eq(1))
   *   .returning("id", "age")
   *   .$castTo<{ id: number; age: number }>()
   *   .toSQL()
   * // DELETE FROM "users" WHERE ("id" = $1) RETURNING "id", "age"
   * // params: [1]
   * ```
   */
  $castTo<R>(this: Returned<O>): DeleteBuilder<DB, T, S, Dia, R>
  $castTo(this: unknown): unknown {
    return this
  }

  /**
   * Runs the statement and returns every row it returns. Needs `.returning(...)` first:
   * without it the call is a type error, and a JavaScript caller gets `NoReturningError`.
   *
   * @example
   * ```ts
   * const rows = await db.deleteFrom("users")
   *   .where(({ users }) => users.id.eq(1))
   *   .returning("id")
   *   .many()
   * // DELETE FROM "users" WHERE ("id" = $1) RETURNING "id"
   * // params: [1]
   * ```
   */
  many(this: Returned<O>, options?: RunOptions): Promise<O[]>
  many(this: unknown, options?: RunOptions): unknown {
    return (this as DeleteBuilder<DB, T, S, Dia, O>).#runner().many(options)
  }

  /**
   * Runs the statement and returns the one row it must return: `NotFoundError` for none,
   * `TooManyRowsError` for more. Needs `.returning(...)` first.
   *
   * @example
   * ```ts
   * const row = await db.deleteFrom("users")
   *   .where(({ users }) => users.id.eq(1))
   *   .returning("id")
   *   .one()
   * // DELETE FROM "users" WHERE ("id" = $1) RETURNING "id"
   * // params: [1]
   * ```
   */
  one(this: Returned<O>, options?: OneOptions): Promise<O>
  one(this: unknown, options?: OneOptions): unknown {
    return (this as DeleteBuilder<DB, T, S, Dia, O>).#runner().one(options)
  }

  /**
   * Runs the statement and returns its first row, or `null`. Needs `.returning(...)` first.
   *
   * @example
   * ```ts
   * const row = await db.deleteFrom("users")
   *   .where(({ users }) => users.id.eq(1))
   *   .returning("id")
   *   .first()
   * // DELETE FROM "users" WHERE ("id" = $1) RETURNING "id"
   * // params: [1]
   * ```
   */
  first(this: Returned<O>, options?: RunOptions): Promise<O | null>
  first(this: unknown, options?: RunOptions): unknown {
    return (this as DeleteBuilder<DB, T, S, Dia, O>).#runner().first(options)
  }

  /**
   * Runs the statement and yields the rows it returns one at a time. Needs `.returning(...)`
   * first and a driver that can stream. Read the stream to its end: a `break` stops the statement,
   * and outside a transaction what it had written may be undone or kept.
   *
   * @example
   * ```ts
   * const rows = db.deleteFrom("users")
   *   .where(({ users }) => users.id.eq(1))
   *   .returning("id")
   *   .stream()
   * for await (const row of rows) console.log(row)
   * // DELETE FROM "users" WHERE ("id" = $1) RETURNING "id"
   * // params: [1]
   * ```
   */
  stream(this: Returned<O>, options?: StreamOptions): AsyncIterable<O>
  stream(this: unknown, options?: StreamOptions): unknown {
    return (this as DeleteBuilder<DB, T, S, Dia, O>).#runner().stream(options)
  }

  /**
   * Returns an `EXPLAIN` of the statement.
   *
   * @example
   * ```ts
   * db.deleteFrom("users").where(({ users }) => users.id.eq(1)).explain().toSQL()
   * // EXPLAIN DELETE FROM "users" WHERE ("id" = $1)
   * // params: [1]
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
   * const remove = db.deleteFrom("users")
   *   .where(({ users }) => users.id.eq(placeholder("id")))
   *   .toCompiled<{ id: number }>()
   * remove({ id: 1 })
   * // DELETE FROM "users" WHERE ("id" = $1)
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
