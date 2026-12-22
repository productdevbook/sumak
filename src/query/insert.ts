import type {
  CTENode,
  ExpressionNode,
  InsertMode,
  InsertNode,
  OnConflictNode,
  SelectNode,
  TableRefNode,
} from "../ast/nodes.ts"
import { outputName } from "../ast/output-name.ts"
import { assertConstantTarget } from "../ast/parameterless.ts"
import { unwrapPredicate } from "../ast/typed-expression.ts"
import type { CompiledQueryFn } from "../builder/compiled.ts"
import type { ExplainBuilder } from "../builder/explain.ts"
import { ON_CONFLICT_CONSTRAINT, PG_ARRAY_FNS } from "../dialect/feature-defs.ts"
import type { Supports } from "../dialect/features.ts"
import { assertDef, unsupportedForm } from "../dialect/features.ts"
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
import type { Problem } from "../problem.ts"
import type { StandardSchemaOutput, StandardSchemaV1 } from "../schema/standard-schema.ts"
import type { SelectRow } from "../schema/types.ts"
import type { CompiledQuery, SQLDialect } from "../types.ts"
import { echo } from "../utils/quote.ts"
import { parseTableRef } from "../utils/table-ref.ts"
import { BATCH, batchEntry, plainInsert } from "./batch-item.ts"
import type { BatchEntry, WriteOutcome } from "./batch-item.ts"
import { Draft } from "./draft.ts"
import type { Aliased, ExpressionLike, RowSource } from "./expression.ts"
import type { AnyOf, Gate, In, Needs } from "./gate.ts"
import type { ScopeSource } from "./known-columns.ts"
import { assertColumnNames, writeSources } from "./known-columns.ts"
import type { Narrowed, Narrowing, NotNullRow } from "./row-types.ts"
import type { Merge, Tables, TypeOfColumn, UniqueName } from "./scope.ts"
import { tableProxies } from "./scope.ts"
import type { TableAlias } from "./select.ts"
import type {
  AliasedFields,
  Base,
  FieldTypes,
  FitsInsert,
  InsertColumns,
  InsertRow,
  NoReturning,
  Predicate,
  Returned,
  UpdateRow,
  WithSystemOverride,
  WriteContext,
  WriteTarget,
} from "./write.ts"
import {
  DEFAULT_NODE,
  checkIdentityWrites,
  checkWritable,
  conflictKeysOf,
  defaultEntries,
  hasThunks,
  thunkColumns,
  onUpdateAssignments,
  Runner,
  assignments,
  deepFreeze,
  fieldNodes,
  predicateOf,
  starNode,
  stripAlias,
  valueNode,
  writeTarget,
} from "./write.ts"

export type Row<DB, T extends keyof DB & string> = SelectRow<DB, T>

export type Scope<DB, T extends keyof DB & string> = { [K in TableAlias<T>]: Row<DB, T> }

type ConflictScope<DB, T extends keyof DB & string> = Merge<Scope<DB, T>, { excluded: Row<DB, T> }>

export type InsertResult<D extends SQLDialect> = [D] extends ["pg" | "mssql"]
  ? Omit<ExecuteResult, "insertId">
  : ExecuteResult

export type CanReturn<D extends SQLDialect> = AnyOf<Supports<D, "RETURNING">, In<D, "mssql">>

type CanUpsert<D extends SQLDialect> = AnyOf<
  Supports<D, "ON_CONFLICT">,
  Supports<D, "ON_DUPLICATE_KEY_UPDATE">
>

/** The refused form extends the allowed one, so a builder of one dialect stays assignable to `SQLDialect`. */
type UnnestOptions<D extends SQLDialect> = { readonly strategy: "unnest" } & Needs<
  D,
  "PG_ARRAY_FNS",
  `values(rows, { strategy: "unnest" })`
>

type Target =
  | {
      readonly columns: readonly string[]
      readonly where?: ExpressionNode
      readonly constraint?: undefined
    }
  | { readonly constraint: string; readonly columns?: undefined }

type Action =
  | { readonly kind: "nothing" }
  | {
      readonly kind: "update"
      readonly set: readonly { column: string; value: ExpressionNode }[]
      readonly where: ExpressionNode | undefined
    }

interface Conflict {
  readonly target: Target | undefined
  readonly action: Action
}

export interface InsertState {
  readonly rowSchema?: StandardSchemaV1 | undefined
  readonly table: TableRefNode
  readonly alias: string
  readonly rows: readonly (readonly (readonly [string, ExpressionNode])[])[]
  readonly source: { readonly columns: readonly string[]; readonly query: SelectNode } | undefined
  readonly defaultValues: boolean
  readonly unnest: boolean
  readonly returning: readonly ExpressionNode[]
  readonly conflict: Conflict | undefined
  readonly insertMode: InsertMode | undefined
  readonly overriding: "SYSTEM" | "USER" | undefined
  readonly ctes: readonly CTENode[]
  readonly label?: string
}

function alignColumns(columns: readonly string[], query: SelectNode): SelectNode {
  const names = query.columns.map(outputName)
  if (names.length !== columns.length || names.some((n) => n === undefined)) {
    throw new InvalidQueryError(
      ".fromSelect() needs the query to select named columns (no selectAll()): " +
        `expected [${columns.join(", ")}].`,
    )
  }
  if (names.every((n, i) => n === columns[i])) return query
  if (query.setOp) {
    throw new InvalidQueryError(
      `.fromSelect() lists the columns as [${columns.join(", ")}] but the query selects [${names.join(", ")}]. ` +
        "Put them in the same order: a set operation cannot be reordered.",
    )
  }
  const byName = new Map(query.columns.map((c, i) => [names[i]!, c]))
  return { ...query, columns: columns.map((c) => byName.get(c)!) }
}

export class InsertBuilder<
  DB,
  T extends keyof DB & string,
  Dia extends SQLDialect,
  O = NoReturning,
> {
  readonly #ctx: WriteContext
  readonly #state: InsertState
  #built: InsertNode | undefined

  /** @internal use `WriteRoot.insertInto()` */
  constructor(ctx: WriteContext, state: InsertState) {
    this.#ctx = ctx
    this.#state = state
  }

  #next<O2 = O>(patch: Partial<InsertState>): InsertBuilder<DB, T, Dia, O2> {
    return new InsertBuilder<DB, T, Dia, O2>(this.#ctx, { ...this.#state, ...patch })
  }

  #sources(): ScopeSource[] {
    return writeSources(this.#state.table, [], this.#ctx.schema, [])
  }

  #targetWhere(where: unknown): { where?: ExpressionNode } {
    if (where === undefined) return {}
    const dialect = this.#ctx.dialect.name
    if (dialect !== "pg" && dialect !== "sqlite") {
      throw unsupportedForm(dialect, "onConflict(columns, { where })", ["pg", "sqlite"])
    }
    const node = predicateOf(
      where,
      ".onConflict where",
      () => tableProxies(this.#sources()),
      unwrapPredicate,
    )
    assertConstantTarget(node)
    return { where: stripAlias(node, this.#state.alias) }
  }

  #assertSource(kind: string): void {
    const st = this.#state
    const has =
      st.rows.length > 0
        ? "values()"
        : st.source
          ? "fromSelect()"
          : st.defaultValues
            ? "defaultValues()"
            : undefined
    if (has !== undefined && has !== kind) {
      throw new ConflictingClausesError(
        `.${kind.replace("()", "")}() cannot be combined with .${has.replace("()", "")}(): an INSERT has one source of rows.`,
      )
    }
  }

  /**
   * Sets the rows to insert: one object, or an array of them. A column left out takes its
   * default; `undefined` is skipped.
   *
   * @example
   * ```ts
   * db.insertInto("users")
   *   .values([{ name: "Ada", email: "ada@example.com" }, { name: "Bob", email: "bob@example.com" }])
   *   .toSQL()
   * // INSERT INTO "users" ("name", "email") VALUES ($1, $2), ($3, $4)
   * // params: ["Ada", "ada@example.com", "Bob", "bob@example.com"]
   * ```
   *
   * `{ strategy: "unnest" }` sends one array per column (PostgreSQL), so the statement text is the
   * same for 1 and for 10,000 rows and the parameter limit does not grow with them. Every row
   * sets the same columns, with plain values, and no column is itself an array.
   *
   * @example
   * ```ts
   * db.insertInto("users")
   *   .values(
   *     [{ name: "Ada", email: "ada@example.com" }, { name: "Bob", email: "bob@example.com" }],
   *     { strategy: "unnest" },
   *   )
   *   .toSQL()
   * // INSERT INTO "users" ("name", "email") SELECT * FROM unnest($1::text[], $2::text[])
   * // params: [["Ada", "Bob"], ["ada@example.com", "bob@example.com"]]
   * ```
   */
  values(
    rows: InsertRow<DB[T]> | readonly InsertRow<DB[T]>[],
    options?: UnnestOptions<Dia>,
  ): InsertBuilder<DB, T, Dia, O> {
    this.#assertSource("values()")
    const strategy = (options as unknown as { strategy?: unknown } | undefined)?.strategy
    if (strategy !== undefined) {
      if (strategy !== "unnest") {
        throw new InvalidArgumentError(`values(): strategy takes "unnest", got ${echo(strategy)}.`)
      }
      assertDef(this.#ctx.dialect.name, PG_ARRAY_FNS)
    }
    const list: readonly unknown[] = Array.isArray(rows) ? rows : [rows]
    if (list.length === 0) {
      throw new EmptyQueryError(
        ".values([]) requires at least one row: an empty array would emit an INSERT with no VALUES.",
      )
    }
    const target = writeTarget(this.#ctx, this.#state.table)
    const added = list.map((row) => {
      if (typeof row !== "object" || row === null || Array.isArray(row)) {
        throw new InvalidArgumentError(".values() takes a row object or an array of them.")
      }
      const entries: (readonly [string, ExpressionNode])[] = []
      for (const [column, value] of Object.entries(row)) {
        if (value === undefined) continue
        checkWritable(target, column, true)
        entries.push([column, valueNode(value, target, column)])
      }
      return entries
    })
    return this.#next({
      rows: [...this.#state.rows, ...added],
      unnest: strategy === "unnest" || this.#state.unnest,
    })
  }

  /**
   * Inserts the rows of a query: name the columns, then give a query that returns them.
   *
   * @example
   * ```ts
   * db.insertInto("posts")
   *   .fromSelect(["userId", "title"], db.selectFrom("users").select(({ users }) => ({ userId: users.id, title: users.name })))
   *   .toSQL()
   * // INSERT INTO "posts" ("userId", "title") SELECT "id" AS "userId", "name" AS "title"
   * //   FROM "users"
   * ```
   */
  fromSelect<K extends InsertColumns<DB[T]>, R>(
    columns: readonly [K, ...K[]],
    query: RowSource<R> & FitsInsert<DB[T], K, R>,
  ): InsertBuilder<DB, T, Dia, O> {
    this.#assertSource("fromSelect()")
    if (new Set(columns).size !== columns.length) {
      throw new ConflictingClausesError(
        `.fromSelect() lists a column twice: [${columns.join(", ")}].`,
      )
    }
    return this.#next({ source: { columns, query: query.build() } })
  }

  /**
   * Inserts one row of defaults: `INSERT ... DEFAULT VALUES`.
   *
   * @example
   * ```ts
   * db.insertInto("posts").defaultValues().toSQL()
   * // INSERT INTO "posts" DEFAULT VALUES
   * ```
   */
  defaultValues(): InsertBuilder<DB, T, Dia, O> {
    this.#assertSource("defaultValues()")
    return this.#next({ defaultValues: true })
  }

  /**
   * Skips a row that breaks a unique constraint: `INSERT OR IGNORE` (SQLite) or `INSERT
   * IGNORE` (MySQL). PostgreSQL uses `onConflict().doNothing()`.
   *
   * @example
   * ```ts
   * sqliteDb.insertInto("users")
   *   .values({ name: "Ada", email: "ada@example.com" })
   *   .orIgnore()
   *   .toSQL()
   * // SQLite: INSERT OR IGNORE INTO "users" ("name", "email") VALUES (?, ?)
   * // params: ["Ada", "ada@example.com"]
   * ```
   */
  orIgnore(
    this: Gate<Dia, Supports<Dia, "INSERT_OR_IGNORE">, "INSERT OR IGNORE">,
  ): InsertBuilder<DB, T, Dia, O>
  orIgnore(this: unknown): unknown {
    return (this as InsertBuilder<DB, T, Dia, O>).#next({ insertMode: "INSERT OR IGNORE" })
  }

  /**
   * Replaces a row that breaks a unique constraint: `INSERT OR REPLACE` (SQLite) or
   * `REPLACE` (MySQL).
   *
   * @example
   * ```ts
   * sqliteDb.insertInto("users")
   *   .values({ name: "Ada", email: "ada@example.com" })
   *   .orReplace()
   *   .toSQL()
   * // SQLite: INSERT OR REPLACE INTO "users" ("name", "email") VALUES (?, ?)
   * // params: ["Ada", "ada@example.com"]
   * ```
   */
  orReplace(
    this: Gate<Dia, Supports<Dia, "INSERT_OR_IGNORE">, "INSERT OR REPLACE">,
  ): InsertBuilder<DB, T, Dia, O>
  orReplace(this: unknown): unknown {
    return (this as InsertBuilder<DB, T, Dia, O>).#next({ insertMode: "INSERT OR REPLACE" })
  }

  /**
   * Lets the insert write a `GENERATED ALWAYS` identity column: `OVERRIDING SYSTEM VALUE`
   * (PostgreSQL).
   *
   * @example
   * ```ts
   * db.insertInto("users")
   *   .overridingSystemValue()
   *   .values({ id: 1, name: "Ada", email: "ada@example.com" })
   *   .toSQL()
   * // INSERT INTO "users" ("id", "name", "email") OVERRIDING SYSTEM VALUE VALUES ($1,
   * //   $2, $3)
   * // params: [1, "Ada", "ada@example.com"]
   * ```
   */
  overridingSystemValue(
    this: Gate<Dia, Supports<Dia, "INSERT_OVERRIDING">, "OVERRIDING SYSTEM VALUE">,
  ): InsertBuilder<WithSystemOverride<DB, T>, T, Dia, O>
  overridingSystemValue(this: unknown): unknown {
    return (this as InsertBuilder<DB, T, Dia, O>).#next({ overriding: "SYSTEM" })
  }

  /**
   * Lets a `GENERATED BY DEFAULT` identity column take its own value over the one given:
   * `OVERRIDING USER VALUE` (PostgreSQL).
   *
   * @example
   * ```ts
   * db.insertInto("users")
   *   .values({ id: 1, name: "Ada", email: "ada@example.com" })
   *   .overridingUserValue()
   *   .toSQL()
   * // INSERT INTO "users" ("id", "name", "email") OVERRIDING USER VALUE VALUES ($1, $2,
   * //   $3)
   * // params: [1, "Ada", "ada@example.com"]
   * ```
   */
  overridingUserValue(
    this: Gate<Dia, Supports<Dia, "INSERT_OVERRIDING">, "OVERRIDING USER VALUE">,
  ): InsertBuilder<DB, T, Dia, O>
  overridingUserValue(this: unknown): unknown {
    return (this as InsertBuilder<DB, T, Dia, O>).#next({ overriding: "USER" })
  }

  /**
   * Starts an upsert for a unique violation. Name the columns (or `{ constraint }` on
   * PostgreSQL), then finish with `.doNothing()` or `.doUpdate(...)`. Without columns
   * `.doNothing()` skips a row that breaks any unique key, on every database. MySQL prints `ON
   * DUPLICATE KEY UPDATE` and SQL Server a `MERGE`, which needs the key in the schema, with
   * `NOT NULL` columns.
   *
   * @example
   * ```ts
   * db.insertInto("users")
   *   .values({ name: "Ada", email: "ada@example.com" })
   *   .onConflict(["email"])
   *   .doNothing()
   *   .toSQL()
   * // INSERT INTO "users" ("name", "email") VALUES ($1, $2) ON CONFLICT ("email") DO
   * //   NOTHING
   * // params: ["Ada", "ada@example.com"]
   *
   * db.insertInto("users")
   *   .values({ name: "Ada", email: "ada@example.com" })
   *   .onConflict()
   *   .doNothing()
   *   .toSQL()
   * // INSERT INTO "users" ("name", "email") VALUES ($1, $2) ON CONFLICT DO NOTHING
   * // params: ["Ada", "ada@example.com"]
   * ```
   *
   * `where` names a partial unique index by its predicate (PostgreSQL and SQLite). It takes no
   * parameters: write constants with `sql.lit()`.
   *
   * @example
   * ```ts
   * db.insertInto("users")
   *   .values({ name: "Ada", email: "ada@example.com" })
   *   .onConflict(["email"], { where: ({ users }) => users.age.isNull() })
   *   .doUpdate(({ excluded }) => ({ name: excluded.name }))
   *   .toSQL()
   * // INSERT INTO "users" ("name", "email") VALUES ($1, $2) ON CONFLICT ("email") WHERE
   * //   ("age" IS NULL) DO UPDATE SET "name" = "excluded"."name"
   * // params: ["Ada", "ada@example.com"]
   * ```
   */
  onConflict(
    this: Gate<Dia, Supports<Dia, "ON_CONFLICT_CONSTRAINT">, "ON CONFLICT ON CONSTRAINT">,
    target: { constraint: string },
  ): ConflictBuilder<DB, T, Dia, O, true>
  onConflict(this: Gate<Dia, CanUpsert<Dia>, "ON CONFLICT">): ConflictBuilder<DB, T, Dia, O, false>
  onConflict(
    this: Gate<Dia, In<Dia, "pg" | "sqlite">, "onConflict(columns, { where })">,
    target: readonly [keyof DB[T] & string, ...(keyof DB[T] & string)[]],
    options: { readonly where: Predicate<Scope<DB, T>> },
  ): ConflictBuilder<DB, T, Dia, O, true>
  onConflict(
    this: Gate<Dia, CanUpsert<Dia>, "ON CONFLICT">,
    target: readonly [keyof DB[T] & string, ...(keyof DB[T] & string)[]],
  ): ConflictBuilder<DB, T, Dia, O, true>
  onConflict(
    this: unknown,
    target?: readonly string[] | { constraint: string },
    options?: { readonly where?: unknown },
  ): unknown {
    const self = this as InsertBuilder<DB, T, Dia, O>
    let resolved: Target | undefined
    if (target === undefined) {
      resolved = undefined
    } else if (Array.isArray(target)) {
      assertColumnNames(target, self.#sources())
      resolved = { columns: target as readonly string[], ...self.#targetWhere(options?.where) }
    } else {
      resolved = { constraint: (target as { constraint: string }).constraint }
    }
    if (options?.where !== undefined && resolved?.columns === undefined) {
      throw new InvalidArgumentError("onConflict() takes a where only with conflict columns.")
    }
    return new ConflictBuilder<DB, T, Dia, O, boolean>(
      self.#sources()[0]!,
      resolved,
      (conflict) => self.#next({ conflict }),
      writeTarget(self.#ctx, self.#state.table),
    )
  }

  /**
   * Returns the named columns of the inserted rows. It makes `many()`, `one()` and `first()`
   * available.
   *
   * @example
   * ```ts
   * db.insertInto("users")
   *   .values({ name: "Ada", email: "ada@example.com" })
   *   .returning("id", "name")
   *   .toSQL()
   * // INSERT INTO "users" ("name", "email") VALUES ($1, $2) RETURNING "id", "name"
   * // params: ["Ada", "ada@example.com"]
   * ```
   */
  returning<K extends UniqueName<Scope<DB, T>>>(
    this: Gate<Dia, CanReturn<Dia>, "RETURNING">,
    ...names: K[]
  ): InsertBuilder<DB, T, Dia, Merge<Base<O>, { [P in K]: TypeOfColumn<Scope<DB, T>, P> }>>
  returning<R extends Record<string, ExpressionLike<unknown>>>(
    this: Gate<Dia, CanReturn<Dia>, "RETURNING">,
    fields: (tables: Tables<Scope<DB, T>>) => R,
  ): InsertBuilder<DB, T, Dia, Merge<Base<O>, FieldTypes<R>>>
  returning<R extends Record<string, ExpressionLike<unknown>>>(
    this: Gate<Dia, CanReturn<Dia>, "RETURNING">,
    fields: R,
  ): InsertBuilder<DB, T, Dia, Merge<Base<O>, FieldTypes<R>>>
  returning<A extends Aliased<unknown, string>[]>(
    this: Gate<Dia, CanReturn<Dia>, "RETURNING">,
    ...items: A
  ): InsertBuilder<DB, T, Dia, Merge<Base<O>, AliasedFields<A>>>
  returning(this: unknown, ...args: unknown[]): unknown {
    const self = this as InsertBuilder<DB, T, Dia, O>
    const nodes = fieldNodes(args, "returning", () => self.#sources())
    return self.#next({ returning: [...self.#state.returning, ...nodes] })
  }

  /**
   * Returns every column of the inserted rows.
   *
   * @example
   * ```ts
   * db.insertInto("users")
   *   .values({ name: "Ada", email: "ada@example.com" })
   *   .returningAll()
   *   .toSQL()
   * // INSERT INTO "users" ("name", "email") VALUES ($1, $2) RETURNING *
   * // params: ["Ada", "ada@example.com"]
   * ```
   */
  returningAll(
    this: Gate<Dia, CanReturn<Dia>, "RETURNING">,
  ): InsertBuilder<DB, T, Dia, Merge<Base<O>, Row<DB, T>>>
  returningAll(this: unknown): unknown {
    const self = this as InsertBuilder<DB, T, Dia, O>
    return self.#next({ returning: [...self.#state.returning, starNode()] })
  }

  /**
   * Adds a common table expression to the statement.
   *
   * @example
   * ```ts
   * db.insertInto("posts")
   *   .with("authors", db.selectFrom("users").select("id"))
   *   .values({ userId: 1, title: "Hello" })
   *   .toSQL()
   * // WITH "authors" AS (SELECT "id" FROM "users") INSERT INTO "posts" ("userId",
   * //   "title") VALUES ($1, $2)
   * // params: [1, "Hello"]
   * ```
   */
  with<N extends string, R>(
    name: N,
    query: RowSource<R>,
    options?: { recursive?: boolean },
  ): InsertBuilder<DB & { [K in N]: R }, T, Dia, O> {
    const cte: CTENode = { name, query: query.build(), recursive: options?.recursive === true }
    return this.#next({ ctes: [...this.#state.ctes, cte] }) as unknown as InsertBuilder<
      DB & { [K in N]: R },
      T,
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
   * db.insertInto("users")
   *   .$call((q) => q.values({ name: "Ada", email: "ada@example.com" }))
   *   .toSQL()
   * // INSERT INTO "users" ("name", "email") VALUES ($1, $2)
   * // params: ["Ada", "ada@example.com"]
   * ```
   */
  $call<R>(fn: (query: InsertBuilder<DB, T, Dia, O>) => R): R {
    return fn(this)
  }

  /**
   * Applies `apply` only when `condition` is true.
   *
   * @example
   * ```ts
   * sqliteDb.insertInto("users")
   *   .values({ name: "Ada", email: "ada@example.com" })
   *   .$if(true, (q) => q.orIgnore())
   *   .toSQL()
   * // SQLite: INSERT OR IGNORE INTO "users" ("name", "email") VALUES (?, ?)
   * // params: ["Ada", "ada@example.com"]
   * ```
   */
  $if(
    condition: boolean,
    apply: (query: InsertBuilder<DB, T, Dia, O>) => InsertBuilder<DB, T, Dia, O>,
  ): InsertBuilder<DB, T, Dia, O> {
    return condition ? apply(this) : this
  }

  /**
   * Names the statement in query events, logs and spans. `toSQL()` does not change; with
   * `sumak({ sqlComments: true })` the text sent starts with `/* label=... *\/`. The run option
   * `label` wins over it. Use fixed names written in the code, never a value from a request.
   *
   * @example
   * ```ts
   * db.insertInto("users")
   *   .values({ name: "Ada", email: "ada@example.com" })
   *   .label("users.create")
   *   .toSQL()
   * // INSERT INTO "users" ("name", "email") VALUES ($1, $2)
   * // params: ["Ada", "ada@example.com"]
   * ```
   */
  label(name: string): InsertBuilder<DB, T, Dia, O> {
    return this.#next({ label: assertLabel(name) })
  }

  /**
   * Returns the frozen statement node. `db.compile(node)` prints it.
   *
   * @example
   * ```ts
   * const node = db.insertInto("users")
   *   .values({ name: "Ada", email: "ada@example.com" })
   *   .build()
   * db.compile(node)
   * // INSERT INTO "users" ("name", "email") VALUES ($1, $2)
   * // params: ["Ada", "ada@example.com"]
   * ```
   */
  build(): InsertNode {
    return deepFreeze(this.#node())
  }

  /** The statement before it is frozen, for what no code outside sumak sees. */
  #node(): InsertNode {
    if (this.#built) return this.#built
    const st = this.#state
    const target = writeTarget(this.#ctx, st.table)
    const thunks = st.rows.length > 0 ? thunkColumns(target, "defaultFn") : []
    let columns: string[] = []
    let values: ExpressionNode[][] = []
    let source: SelectNode | undefined
    if (st.source) {
      columns = [...st.source.columns]
      source = alignColumns(st.source.columns, st.source.query)
    } else if (st.rows.length > 0) {
      const rows =
        thunks.length === 0
          ? st.rows
          : st.rows.map((row) => [
              ...row,
              ...defaultEntries(
                target,
                row.map(([c]) => c),
                thunks,
              ),
            ])
      const seen = new Set<string>()
      for (const row of rows) for (const [c] of row) seen.add(c)
      columns = [...seen]
      if (columns.length === 0) {
        throw new EmptyQueryError(
          ".values({}) requires at least one column: an empty object would produce invalid SQL. " +
            "Use .defaultValues() for `INSERT ... DEFAULT VALUES`.",
        )
      }
      checkIdentityWrites(target, columns, st.overriding)
      const missing = rows.some((row) => row.length !== columns.length)
      if (missing && this.#ctx.dialect.name === "sqlite") {
        throw unsupportedForm(
          "sqlite",
          ".values() rows that omit different columns (SQLite has no DEFAULT in VALUES: give every row the same columns, or insert the rows separately)",
          ["pg", "mysql", "mariadb", "mssql"],
        )
      }
      values = rows.map((row) => {
        if (!missing && row.every(([c], i) => c === columns[i]))
          return row.map(([, value]) => value)
        const byColumn = new Map(row)
        return columns.map((c) => byColumn.get(c) ?? DEFAULT_NODE)
      })
    } else if (!st.defaultValues) {
      throw new EmptyQueryError(
        "The INSERT has nothing to insert: call .values(), .fromSelect() or .defaultValues().",
      )
    }
    const node: InsertNode = {
      type: "insert",
      table: st.table,
      columns,
      values,
      returning: st.returning.map((r) => stripAlias(r, st.alias)),
      ctes: [...st.ctes],
    }
    if (source) node.source = source
    if (st.defaultValues) node.defaultValues = true
    if (st.unnest) node.unnest = {}
    if (st.insertMode) node.insertMode = st.insertMode
    if (st.overriding) node.overriding = st.overriding
    if (st.label !== undefined) node.label = st.label
    if (st.conflict) this.#applyConflict(node, st.conflict, target)
    const dynamic =
      thunks.length > 0 ||
      (st.conflict?.action.kind === "update" && hasThunks(target, "onUpdateFn"))
    if (!dynamic) this.#built = node
    return node
  }

  #applyConflict(node: InsertNode, conflict: Conflict, written: WriteTarget | undefined): void {
    const { target } = conflict
    const action: Action =
      conflict.action.kind === "update"
        ? {
            ...conflict.action,
            set: [
              ...conflict.action.set,
              ...onUpdateAssignments(
                written,
                conflict.action.set.map((s) => s.column),
              ),
            ],
          }
        : conflict.action
    if (target?.constraint !== undefined) assertDef(this.#ctx.dialect.name, ON_CONFLICT_CONSTRAINT)
    if (this.#ctx.dialect.name !== "mysql") {
      const out: OnConflictNode = {
        columns: target?.columns ? [...target.columns] : [],
        action: action.kind === "nothing" ? "nothing" : { set: [...action.set] },
      }
      if (target?.constraint) out.constraint = target.constraint
      if (this.#ctx.dialect.name === "mssql" && written) out.keys = conflictKeysOf(written)
      if (target?.columns && target.where) out.targetWhere = target.where
      if (action.kind === "update" && action.where) out.where = action.where
      node.onConflict = out
      return
    }
    if (action.kind === "update" && action.where) {
      throw unsupportedForm(
        "mysql",
        ".doUpdate(set, where) (ON DUPLICATE KEY UPDATE cannot take a condition)",
        ["pg", "sqlite", "mssql"],
      )
    }
    if (action.kind === "nothing") {
      const column = target?.columns?.[0] ?? node.columns[0]
      if (column === undefined) {
        throw unsupportedForm(
          "mysql",
          ".doNothing() without a conflict target (pass a target to onConflict([...]))",
          ["pg", "sqlite"],
        )
      }
      node.onDuplicateKeyUpdate = [
        { column, value: Object.freeze({ type: "column_ref", column }) as ExpressionNode },
      ]
      return
    }
    node.onDuplicateKeyUpdate = action.set.map((s) => ({
      column: s.column,
      value: s.value,
    }))
  }

  /**
   * Compiles the statement to `{ sql, params }`. Nothing is sent to the database. `pretty` puts
   * each clause on a line of its own.
   *
   * @example
   * ```ts
   * db.insertInto("users").values({ name: "Ada", email: "ada@example.com" }).toSQL()
   * // INSERT INTO "users" ("name", "email") VALUES ($1, $2)
   * // params: ["Ada", "ada@example.com"]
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
   * db.insertInto("users").values({ name: "Ada", email: "ada@example.com" }).toDebugSQL()
   * // INSERT INTO "users" ("name", "email") VALUES ('Ada', 'ada@example.com')
   * ```
   */
  toDebugSQL(): string {
    return this.#runner().toDebugSQL()
  }

  /**
   * Runs the statement and returns `{ affected }`, the number of rows it changed. Needs a
   * `driver`; without one it throws `MissingDriverError`.
   *
   * On MySQL and SQLite the result also has `insertId`, the generated id of a plain INSERT
   * (no conflict clause) that inserted a row: the first id of a multi-row insert on MySQL, the
   * last on SQLite. PostgreSQL and SQL Server have no `insertId`; use `.returning()` there.
   *
   * @example
   * ```ts
   * const { affected } = await db.insertInto("users")
   *   .values({ name: "Ada", email: "ada@example.com" })
   *   .exec()
   * // INSERT INTO "users" ("name", "email") VALUES ($1, $2)
   * // params: ["Ada", "ada@example.com"]
   * ```
   */
  async exec(options?: RunOptions): Promise<InsertResult<Dia>> {
    const result = await this.#runner().exec(options)
    if (result.insertId === undefined) return result as InsertResult<Dia>
    return (plainInsert(this.#node()) ? result : { affected: result.affected }) as InsertResult<Dia>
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
   * const rows = await db.insertInto("users")
   *   .values({ name: "Ada", email: "ada@example.com" })
   *   .returning("id", "age")
   *   .validateWith(z.object({ id: z.number(), age: z.number().nullable() }))
   *   .many()
   * // INSERT INTO "users" ("name", "email") VALUES ($1, $2) RETURNING "id", "age"
   * // params: ["Ada", "ada@example.com"]
   * ```
   */
  validateWith<V extends StandardSchemaV1>(
    this: Returned<O>,
    schema: V,
  ): InsertBuilder<DB, T, Dia, StandardSchemaOutput<V>>
  validateWith(this: unknown, schema: StandardSchemaV1): unknown {
    assertStandardSchema(schema)
    return (this as InsertBuilder<DB, T, Dia, O>).#next({ rowSchema: schema })
  }

  /**
   * Gives the named columns of the row a narrower type. Types only: the statement is the same and
   * nothing is checked at run time, so a wrong type here is a wrong row there. A type that does not
   * fit the current one is a type error.
   *
   * @example
   * ```ts
   * db.insertInto("users")
   *   .values({ name: "Ada", email: "ada@example.com" })
   *   .returning("id", "age")
   *   .$narrowType<{ age: 18 | 21 }>()
   *   .toSQL()
   * // INSERT INTO "users" ("name", "email") VALUES ($1, $2) RETURNING "id", "age"
   * // params: ["Ada", "ada@example.com"]
   * ```
   */
  $narrowType<N extends Narrowing<O, N>>(
    this: Returned<O>,
  ): InsertBuilder<DB, T, Dia, Narrowed<O, N>>
  $narrowType(this: unknown): unknown {
    return this
  }

  /**
   * Takes `null` out of the named columns. Types only: nothing is checked at run time.
   *
   * @example
   * ```ts
   * db.insertInto("users")
   *   .values({ name: "Ada", email: "ada@example.com" })
   *   .returning("id", "age")
   *   .$notNull<"age">()
   *   .toSQL()
   * // INSERT INTO "users" ("name", "email") VALUES ($1, $2) RETURNING "id", "age"
   * // params: ["Ada", "ada@example.com"]
   * ```
   */
  $notNull<K extends keyof O>(this: Returned<O>): InsertBuilder<DB, T, Dia, NotNullRow<O, K>>
  $notNull(this: unknown): unknown {
    return this
  }

  /**
   * Replaces the row type. Types only: nothing is checked at run time, and any type is accepted.
   *
   * @example
   * ```ts
   * db.insertInto("users")
   *   .values({ name: "Ada", email: "ada@example.com" })
   *   .returning("id", "age")
   *   .$castTo<{ id: number; age: number }>()
   *   .toSQL()
   * // INSERT INTO "users" ("name", "email") VALUES ($1, $2) RETURNING "id", "age"
   * // params: ["Ada", "ada@example.com"]
   * ```
   */
  $castTo<R>(this: Returned<O>): InsertBuilder<DB, T, Dia, R>
  $castTo(this: unknown): unknown {
    return this
  }

  /**
   * Runs the statement and returns every row it returns. Needs `.returning(...)` first:
   * without it the call is a type error, and a JavaScript caller gets `NoReturningError`.
   *
   * @example
   * ```ts
   * const rows = await db.insertInto("users")
   *   .values({ name: "Ada", email: "ada@example.com" })
   *   .returning("id")
   *   .many()
   * // INSERT INTO "users" ("name", "email") VALUES ($1, $2) RETURNING "id"
   * // params: ["Ada", "ada@example.com"]
   * ```
   */
  many(this: Returned<O>, options?: RunOptions): Promise<O[]>
  many(this: unknown, options?: RunOptions): unknown {
    return (this as InsertBuilder<DB, T, Dia, O>).#runner().many(options)
  }

  /**
   * Runs the statement and returns the one row it must return: `NotFoundError` for none,
   * `TooManyRowsError` for more. Needs `.returning(...)` first.
   *
   * @example
   * ```ts
   * const row = await db.insertInto("users")
   *   .values({ name: "Ada", email: "ada@example.com" })
   *   .returning("id")
   *   .one()
   * // INSERT INTO "users" ("name", "email") VALUES ($1, $2) RETURNING "id"
   * // params: ["Ada", "ada@example.com"]
   * ```
   */
  one(this: Returned<O>, options?: OneOptions): Promise<O>
  one(this: unknown, options?: OneOptions): unknown {
    return (this as InsertBuilder<DB, T, Dia, O>).#runner().one(options)
  }

  /**
   * Runs the statement and returns its first row, or `null`. Needs `.returning(...)` first.
   *
   * @example
   * ```ts
   * const row = await db.insertInto("users")
   *   .values({ name: "Ada", email: "ada@example.com" })
   *   .returning("id")
   *   .first()
   * // INSERT INTO "users" ("name", "email") VALUES ($1, $2) RETURNING "id"
   * // params: ["Ada", "ada@example.com"]
   * ```
   */
  first(this: Returned<O>, options?: RunOptions): Promise<O | null>
  first(this: unknown, options?: RunOptions): unknown {
    return (this as InsertBuilder<DB, T, Dia, O>).#runner().first(options)
  }

  /**
   * Runs the statement and yields the rows it returns one at a time. Needs `.returning(...)`
   * first and a driver that can stream. Read the stream to its end: a `break` stops the statement,
   * and outside a transaction what it had written may be undone or kept.
   *
   * @example
   * ```ts
   * const rows = db.insertInto("users")
   *   .values({ name: "Ada", email: "ada@example.com" })
   *   .returning("id")
   *   .stream()
   * for await (const row of rows) console.log(row)
   * // INSERT INTO "users" ("name", "email") VALUES ($1, $2) RETURNING "id"
   * // params: ["Ada", "ada@example.com"]
   * ```
   */
  stream(this: Returned<O>, options?: StreamOptions): AsyncIterable<O>
  stream(this: unknown, options?: StreamOptions): unknown {
    return (this as InsertBuilder<DB, T, Dia, O>).#runner().stream(options)
  }

  /**
   * Returns an `EXPLAIN` of the statement.
   *
   * @example
   * ```ts
   * db.insertInto("users")
   *   .values({ name: "Ada", email: "ada@example.com" })
   *   .explain()
   *   .toSQL()
   * // EXPLAIN INSERT INTO "users" ("name", "email") VALUES ($1, $2)
   * // params: ["Ada", "ada@example.com"]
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
   * const insert = db.insertInto("users")
   *   .values({ name: placeholder("name"), email: placeholder("email") })
   *   .toCompiled<{ name: string; email: string }>()
   * insert({ name: "Ada", email: "ada@example.com" })
   * // INSERT INTO "users" ("name", "email") VALUES ($1, $2)
   * ```
   */
  toCompiled<P extends Record<string, unknown> = Record<string, unknown>>(): CompiledQueryFn<P, O> {
    return this.#runner().toCompiled<P>()
  }

  [BATCH](): BatchEntry<WriteOutcome<O, InsertResult<Dia>>> {
    return batchEntry(this.#ctx, this.#node(), { rowSchema: this.#state.rowSchema })
  }

  #runner(): Runner<O> {
    return new Runner<O>(this.#ctx, () => new Draft(this.#node()), this.#state.rowSchema)
  }
}

export class ConflictBuilder<
  DB,
  T extends keyof DB & string,
  Dia extends SQLDialect,
  O,
  HasTarget extends boolean,
> {
  readonly #row: ScopeSource
  readonly #target: Target | undefined
  readonly #done: (conflict: Conflict) => unknown
  readonly #write: WriteTarget | undefined

  /** @internal */
  constructor(
    row: ScopeSource,
    target: Target | undefined,
    done: (conflict: Conflict) => unknown,
    write?: WriteTarget,
  ) {
    this.#row = row
    this.#target = target
    this.#done = done
    this.#write = write
  }

  /**
   * Ends the upsert: a row that conflicts is skipped.
   *
   * @example
   * ```ts
   * db.insertInto("users")
   *   .values({ name: "Ada", email: "ada@example.com" })
   *   .onConflict(["email"])
   *   .doNothing()
   *   .toSQL()
   * // INSERT INTO "users" ("name", "email") VALUES ($1, $2) ON CONFLICT ("email") DO
   * //   NOTHING
   * // params: ["Ada", "ada@example.com"]
   * ```
   */
  doNothing(): InsertBuilder<DB, T, Dia, O> {
    return this.#done({ target: this.#target, action: { kind: "nothing" } }) as InsertBuilder<
      DB,
      T,
      Dia,
      O
    >
  }

  /**
   * Ends the upsert: a row that conflicts updates the existing one. The callback sees the
   * stored row and `excluded`, the row that was refused. A second argument adds a `WHERE`.
   *
   * @example
   * ```ts
   * db.insertInto("users")
   *   .values({ name: "Ada", email: "ada@example.com" })
   *   .onConflict(["email"])
   *   .doUpdate(({ excluded }) => ({ name: excluded.name }))
   *   .toSQL()
   * // INSERT INTO "users" ("name", "email") VALUES ($1, $2) ON CONFLICT ("email") DO
   * //   UPDATE SET "name" = "excluded"."name"
   * // params: ["Ada", "ada@example.com"]
   * ```
   */
  doUpdate(
    this: HasTarget extends true
      ? unknown
      : Problem<"doUpdate() needs a conflict target: pass the columns to onConflict([...])">,
    set: UpdateRow<DB[T]> | ((tables: Tables<ConflictScope<DB, T>>) => UpdateRow<DB[T]>),
    where?: Predicate<ConflictScope<DB, T>>,
  ): InsertBuilder<DB, T, Dia, O>
  doUpdate(this: unknown, set: unknown, where?: unknown): unknown {
    const self = this as ConflictBuilder<DB, T, Dia, O, boolean>
    if (self.#target === undefined) {
      throw new EmptyQueryError(
        ".doUpdate() needs a conflict target: pass the columns to onConflict([...]). Without one only .doNothing() is valid.",
      )
    }
    const tables = () =>
      tableProxies([self.#row, { alias: "excluded", columns: self.#row.columns }])
    const assigned = assignments(set, tables, "doUpdate", self.#write)
    const condition =
      where === undefined
        ? undefined
        : predicateOf(where, ".doUpdate where", tables, unwrapPredicate)
    return self.#done({
      target: self.#target,
      action: { kind: "update", set: assigned, where: condition },
    })
  }
}

export function insertInto<DB, T extends keyof DB & string, Dia extends SQLDialect>(
  ctx: WriteContext,
  table: T,
): InsertBuilder<DB, T, Dia> {
  const ref = parseTableRef(table)
  return new InsertBuilder<DB, T, Dia>(ctx, {
    table: Object.freeze(ref),
    alias: ref.name,
    rows: [],
    source: undefined,
    defaultValues: false,
    unnest: false,
    returning: [],
    conflict: undefined,
    insertMode: undefined,
    overriding: undefined,
    ctes: [],
  })
}
