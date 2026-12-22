import type { ASTNode, ExpressionNode } from "./ast/nodes.ts"
import type { TclNode } from "./ast/tcl-nodes.ts"
import type { CompiledQueryFn } from "./builder/compiled.ts"
import { compiledFor } from "./builder/runners.ts"
import { PUBSUB } from "./dialect/feature-defs.ts"
import { assertDef } from "./dialect/features.ts"
import type { Dialect } from "./dialect/types.ts"
import { runDriverBatch, runSequence } from "./driver/batch.ts"
import type { StatementCall } from "./driver/batch.ts"
import {
  assertBatches,
  assertDriver,
  assertIsolation,
  assertTimeouts,
} from "./driver/capabilities.ts"
import { assertOpen, closeDriver } from "./driver/close.ts"
import { startControlled } from "./driver/controlled.ts"
import type { TransactionControl } from "./driver/controlled.ts"
import { MissingDriverError, runExecute, runQuery } from "./driver/execute.ts"
import type { RunContext, SumakExecutor } from "./driver/execute.ts"
import { assertTimeout, isTimeout, startLimit } from "./driver/limit.ts"
import { ChannelListener } from "./driver/listen.ts"
import { ListenerGuard } from "./driver/listeners.ts"
import { logListener } from "./driver/log.ts"
import type { LogOption } from "./driver/log.ts"
import { buildResultPlan } from "./driver/result-plan.ts"
import type { NestedPlan, ResultPlan } from "./driver/result-plan.ts"
import { buildOutputSources } from "./driver/result-sources.ts"
import type { OutputSources } from "./driver/result-sources.ts"
import type { RetryOptions } from "./driver/retry.ts"
import { rowSchemaOf } from "./driver/row-validation.ts"
import { gatedDriver } from "./driver/scope.ts"
import type { Scope } from "./driver/scope.ts"
import { StatementInfo, describeStatement } from "./driver/statement.ts"
import {
  assertTransactionOptions,
  runPinned,
  runSavepoint,
  runTransaction,
} from "./driver/transaction.ts"
import type {
  BatchOptions,
  Driver,
  ExecuteResult,
  OnQueryErrorHandler,
  OnQueryListener,
  QueryTarget,
  Row,
  RunOptions,
  TransactionOptions,
} from "./driver/types.ts"
import type { ErrorOptions } from "./driver/wrap-error.ts"
import { InvalidArgumentError, InvalidConfigError, TransactionCloseError } from "./errors.ts"
import { normalizeQuery } from "./normalize/query.ts"
import type { NormalizeOptions } from "./normalize/types.ts"
import { optimize } from "./optimize/optimizer.ts"
import type { OptimizeOptions } from "./optimize/types.ts"
import { assertFiltersRows } from "./plugin/all-rows.ts"
import { Hookable } from "./plugin/hooks.ts"
import type { HookName, SumakHooks } from "./plugin/hooks.ts"
import { withBinding } from "./plugin/late-bound.ts"
import type { Binding } from "./plugin/late-bound.ts"
import { PluginManager } from "./plugin/plugin-manager.ts"
import { deriveResultContext } from "./plugin/result-context.ts"
import { schemaTableKeys, tableKey } from "./plugin/table-key.ts"
import type { ResultContext, SumakPlugin } from "./plugin/types.ts"
import { adoptPlugins } from "./plugin/validate-targets.ts"
import { WithSchemaPlugin } from "./plugin/with-schema.ts"
import { withBigintParams } from "./printer/integers.ts"
import { TclPrinter } from "./printer/tcl.ts"
import type { PrintOptions } from "./printer/types.ts"
import { batchCalls } from "./query/batch-item.ts"
import type { BatchItem, BatchResults } from "./query/batch-item.ts"
import { withCatalogs } from "./query/catalog-refs.ts"
import type { QueryContext } from "./query/context.ts"
import { copyInto } from "./query/copy-into.ts"
import type { CopyResult } from "./query/copy-into.ts"
import type { DeleteBuilder } from "./query/delete.ts"
import { Draft } from "./query/draft.ts"
import { deepFreeze } from "./query/freeze.ts"
import type { Needs } from "./query/gate.ts"
import { insertMany } from "./query/insert-many.ts"
import type { InsertManyBuilder, InsertManyOptions } from "./query/insert-many.ts"
import type { InsertBuilder } from "./query/insert.ts"
import { mapNames } from "./query/map-names.ts"
import type { MergeTarget } from "./query/merge.ts"
import { annotateParams, hasSensitiveColumn } from "./query/param-codecs.ts"
import type { InList } from "./query/param-codecs.ts"
import { RawStatement } from "./query/raw.ts"
import { SchemaRoot } from "./query/schema-root.ts"
import type { TableAlias } from "./query/select.ts"
import type { SoftDeleteBuilder } from "./query/soft-delete.ts"
import { graphTable, values } from "./query/sources.ts"
import type { GraphTable } from "./query/sources.ts"
import { sql } from "./query/sql.ts"
import type { Interpolated } from "./query/sql.ts"
import { StatementCache } from "./query/statement-cache.ts"
import type { BoundParams } from "./query/statement-cache.ts"
import type { UpdateBuilder } from "./query/update.ts"
import type { SchemaRelations } from "./query/with-relations.ts"
import { writeRoot } from "./query/write-root.ts"
import type { WriteRoot } from "./query/write-root.ts"
import type { InsertRow } from "./query/write.ts"
import { assertCatalogDialect } from "./schema/catalog.ts"
import { functionKeys, isSchema } from "./schema/define-schema.ts"
import type { AnySchema } from "./schema/define-schema.ts"
import { columnKeysOf, nameMapOf } from "./schema/name-map.ts"
import type { ReadableDb, TableNames, WritableDb } from "./schema/schema-types.ts"
import type { SelectRow } from "./schema/types.ts"
import type { CompiledQuery, SQLDialect } from "./types.ts"
import { editDistance } from "./utils/edit-distance.ts"
import { GUARD_PREFIX, PACKET_COLUMN } from "./utils/json-aggregate.ts"
import { assertParameterCount } from "./utils/limits.ts"
import { inNestedStatement } from "./utils/nested-statement.ts"
import { quote, echo } from "./utils/quote.ts"

export interface SumakConfig<S extends AnySchema, D extends SQLDialect = SQLDialect> {
  /** The database dialect: `pgDialect()`, `mysqlDialect()`, `sqliteDialect()` or `mssqlDialect()`. Required. */
  dialect: Dialect<D>
  /** The `defineSchema()` value: the one description of the database. Required. */
  schema: S
  /** Plugins, applied in order. Default: `[]` */
  plugins?: SumakPlugin[]
  /** Lifecycle hooks registered at construction; `db.hook()` adds more later. Default: none */
  hooks?: { [K in HookName]?: SumakHooks[K] }
  /**
   * Optional database driver: enables `.many()` / `.one()` / `.first()` / `.exec()` on builders
   * and `db.transaction()`. Without it sumak still builds SQL; you execute it yourself. Default: none
   */
  driver?: Driver
  /**
   * Called synchronously around every driver call with a `QueryEvent`: its phase, SQL, raw
   * parameters, operation, tables, transaction and label. Nothing it throws reaches the query.
   * Default: none
   */
  onQuery?: OnQueryListener
  /**
   * Receives what an `onQuery` listener, a `log` function or a `debugLogger` sink throws or
   * rejects with. Default: `console.error`, once per listener
   */
  onQueryError?: OnQueryErrorHandler
  /**
   * `true` prints one line with `console.log` for each statement that ends or fails, `"errors"`
   * one with `console.error` for each that fails, and a function receives every `LogEvent`.
   * Parameter values are never printed, only their types. Default: `false`
   */
  log?: LogOption
  /**
   * Starts the text of a labelled statement with `/* label=... *\/`, for `pg_stat_activity` and
   * the server's logs. `toSQL()` does not change. Default: `false`
   */
  sqlComments?: boolean
  /** Exact normalisation of the final statement (flatten AND/OR, drop TRUE conjuncts, int32 folding). Default: true */
  normalize?: boolean | NormalizeOptions
  /** Rewrite rules to run on every statement before the plugins. Default: none, no rule runs */
  optimize?: OptimizeOptions
  /**
   * The most values one statement may bind; a longer one throws `ParameterLimitError` when it is
   * compiled. Set it lower for a pooler or proxy that limits less than the database. Default: the
   * database's own limit (PostgreSQL 65535, MySQL and MariaDB 65535, SQLite 32766, SQL Server 2098),
   * or the driver's when that is lower
   */
  maxParameters?: number
  /**
   * How `in()` binds plain values on PostgreSQL. `"array"` binds the list as one array,
   * `"id" = ANY($1::int4[])`, so the SQL text is the same for every length. It applies to a column
   * of the schema; lists that hold expressions or placeholders, and the other databases, keep one
   * parameter per value. Default: `"values"`
   */
  inList?: InList
  /**
   * What a statement gets when its own run options do not say. `timeoutMs` limits each statement,
   * not a transaction; migrations do not read it. Default: no limit
   */
  defaults?: Pick<RunOptions, "timeoutMs">
  /**
   * What an error carries: the values on a `DbError` and a `ValidationError` (`params`, default
   * false), the caller's stack on a `DbError` (`callSite`, default true), or no `DbError` at all
   * (`wrapDriverErrors: false`).
   */
  errors?: ErrorOptions
}

const CONFIG_KEYS: Record<keyof SumakConfig<AnySchema>, true> = {
  dialect: true,
  schema: true,
  plugins: true,
  hooks: true,
  driver: true,
  onQuery: true,
  onQueryError: true,
  log: true,
  sqlComments: true,
  normalize: true,
  optimize: true,
  maxParameters: true,
  inList: true,
  defaults: true,
  errors: true,
}

const REMOVED_KEYS: Readonly<Record<string, string>> = {
  tables: "pass schema: defineSchema({ tables })",
  optimizeQueries: "use optimize: { rules }; there are no built-in rules to switch off",
  rules: "pass optimize: { rules }",
}

function assertKnownOptions(config: object): void {
  const known = Object.keys(CONFIG_KEYS)
  for (const key of Object.keys(config)) {
    if (Object.hasOwn(CONFIG_KEYS, key)) continue
    if (Object.hasOwn(REMOVED_KEYS, key)) {
      throw new InvalidConfigError(`unknown option ${quote(key)}: ${REMOVED_KEYS[key]}`, key)
    }
    let best: string | undefined
    let bestDistance = 3
    for (const candidate of known) {
      const d = editDistance(key, candidate)
      if (d < bestDistance) {
        best = candidate
        bestDistance = d
      }
    }
    throw new InvalidConfigError(
      best === undefined
        ? `unknown option ${quote(key)}; the options are ${known.join(", ")}`
        : `unknown option ${quote(key)} (did you mean "${best}"?)`,
      key,
    )
  }
}

function assertListenerOptions(config: {
  readonly onQueryError?: unknown
  readonly log?: unknown
  readonly sqlComments?: unknown
}): void {
  const { onQueryError, log, sqlComments } = config
  if (onQueryError !== undefined && typeof onQueryError !== "function") {
    throw new InvalidConfigError("onQueryError must be a function.", "onQueryError")
  }
  if (!["undefined", "boolean", "function"].includes(typeof log) && log !== "errors") {
    throw new InvalidConfigError('log must be true, false, "errors" or a function.', "log")
  }
  if (sqlComments !== undefined && typeof sqlComments !== "boolean") {
    throw new InvalidConfigError("sqlComments must be true or false.", "sqlComments")
  }
}

/** @internal What an instance is made of. */
export interface Core {
  /** The dialect as it was given; `dialect` may bind integers in the driver's form. */
  readonly given: Dialect<SQLDialect>
  readonly dialect: Dialect<SQLDialect>
  readonly schema: AnySchema
  readonly plugins: readonly SumakPlugin[]
  readonly manager: PluginManager
  readonly hooks: Hookable
  /** `undefined` for the defaults. */
  readonly normalize: NormalizeOptions | false | undefined
  readonly optimize: OptimizeOptions | undefined
  readonly maxParameters: number
  readonly inList: InList
  readonly castParams: boolean
  readonly onQuery: OnQueryListener | undefined
  readonly pluginOnQuery: OnQueryListener[]
  readonly log: OnQueryListener | undefined
  readonly guard: ListenerGuard
  readonly sqlComments: boolean
  readonly hidesParams: boolean
  readonly timeoutMs: number
  readonly errors: ErrorOptions | undefined
  readonly columnKeys: RunContext["columnKeys"]
  readonly statements: StatementCache
  /** What `withContext()` was given. */
  readonly context?: unknown
  /** The server its statements go to, once `withReplicas()` made them more than one. */
  readonly target?: QueryTarget
  /** Throws for a statement this instance must not send, as hooks and plugins left it. */
  readonly assertAllowed?: (node: ASTNode) => void
  combinedOnQuery?: OnQueryListener
}

/**
 * The typed database: `S` is the `defineSchema()` value, `D` the dialect. Reads see the tables
 * and views of the schema, writes only its tables.
 *
 * ```ts
 * import { sumak } from "sumak"
 * import { pgDialect } from "sumak/pg"
 *
 * const db = sumak({ dialect: pgDialect(), schema })
 * db.selectFrom("users").select("id").where(({ users }) => users.id.eq(1)).toSQL()
 * ```
 */
export function sumak<S extends AnySchema, D extends SQLDialect = SQLDialect>(
  config: SumakConfig<S, D>,
): Sumak<S, D> {
  assertKnownOptions(config)
  if (
    config.maxParameters !== undefined &&
    !(Number.isSafeInteger(config.maxParameters) && config.maxParameters > 0)
  ) {
    throw new InvalidConfigError(
      `maxParameters must be a positive integer, got ${echo(config.maxParameters)}.`,
      "maxParameters",
    )
  }
  assertListenerOptions(config)
  if (config.inList !== undefined && config.inList !== "values" && config.inList !== "array") {
    throw new InvalidConfigError(
      `inList must be "values" or "array", got ${echo(config.inList)}.`,
      "inList",
    )
  }
  const timeoutMs = config.defaults?.timeoutMs ?? 0
  if (!isTimeout(timeoutMs)) {
    throw new InvalidConfigError(
      `defaults.timeoutMs must be an integer from 0 to 2147483647, got ${echo(timeoutMs)}.`,
      "defaults.timeoutMs",
    )
  }
  if (config.driver) {
    assertDriver(config.driver, config.dialect.name)
    if (timeoutMs > 0) assertTimeouts(config.driver)
  }
  if (!isSchema(config.schema)) {
    throw new InvalidConfigError(
      "sumak() needs a schema: sumak({ dialect, schema: defineSchema({ tables }) }).",
    )
  }
  assertCatalogDialect(config.schema.normalized, config.dialect.name)
  const plugins = adoptPlugins(config.schema, config.plugins ?? [])
  const manager = new PluginManager(plugins)
  const given = config.dialect as Dialect<SQLDialect>
  const core: Core = {
    given,
    dialect: config.driver?.capabilities.integers === "safe" ? withBigintParams(given) : given,
    schema: config.schema,
    plugins,
    manager,
    hooks: new Hookable(),
    normalize:
      config.normalize === false
        ? false
        : typeof config.normalize === "object"
          ? config.normalize
          : undefined,
    optimize: config.optimize,
    maxParameters: Math.min(
      config.maxParameters ?? config.dialect.capabilities.maxParameters,
      config.driver?.capabilities.maxParameters ?? Infinity,
    ),
    inList: config.inList ?? "values",
    castParams: config.driver?.capabilities.castParams === true,
    onQuery: config.onQuery,
    pluginOnQuery: [],
    log: logListener(config.log),
    guard: new ListenerGuard(config.onQueryError),
    sqlComments: config.sqlComments === true,
    hidesParams: hasSensitiveColumn(config.schema.normalized),
    timeoutMs,
    errors: config.errors,
    columnKeys: (table, columns) => columnKeysOf(nameMapOf(config.schema), table, columns),
    statements: new StatementCache(() => core.dialect.createPrinter(), manager),
  }
  for (const [name, handler] of Object.entries(config.hooks ?? {})) {
    if (handler) core.hooks.hook(name as HookName, handler as never)
  }
  runSetup(core, plugins)
  return new Sumak<S, D>(core, config.driver)
}

function runSetup(core: Core, plugins: readonly SumakPlugin[]): void {
  for (const p of plugins) {
    p.setup?.({
      hook: (name, handler) => core.hooks.hook(name, handler),
      addOnQuery: (listener) => {
        core.pluginOnQuery.push(listener)
        core.combinedOnQuery = undefined
      },
      observe: (listener, call) => core.guard.run(listener, undefined, call),
    })
  }
}

function rebuild(core: Core, plugins: readonly SumakPlugin[], hooks: Hookable): Core {
  const manager = new PluginManager([...plugins])
  return {
    ...core,
    plugins,
    manager,
    statements: new StatementCache(() => core.dialect.createPrinter(), manager),
    hooks,
    pluginOnQuery: [...core.pluginOnQuery],
    combinedOnQuery: undefined,
  }
}

export class Sumak<S extends AnySchema, D extends SQLDialect = SQLDialect>
  extends SchemaRoot<
    ReadableDb<S>,
    S["__fns"],
    D,
    ReadableDb<S> & SchemaRelations<S["__relations"]>
  >
  implements SumakExecutor
{
  readonly #core: Core
  readonly #driver: Driver | undefined
  readonly #scope: Scope | undefined
  readonly #write: WriteRoot<WritableDb<S>, D>
  readonly #ctx: QueryContext
  readonly #plans = new WeakMap<ASTNode, ResultPlan>()
  readonly #sources = new WeakMap<ASTNode, OutputSources>()
  readonly #contexts = new WeakMap<NestedPlan, ResultContext>()

  /** The `defineSchema()` value this instance was built from. */
  readonly definition: S
  readonly dialect: Dialect<D>

  /** @internal Use `sumak()`. */
  constructor(core: Core, driver?: Driver, scope?: Scope) {
    const ctx: { -readonly [K in keyof QueryContext]: QueryContext[K] } = {
      dialect: core.dialect,
      compile: (node, binding, options) => compileBuilt(core, node, binding, options),
      compileDraft: (draft) => compileKept(core, draft),
      lower: (node) => lower(core, node),
      maxParameters: core.maxParameters,
      schema: core.schema,
      masks: (column) => core.manager.masks(column),
      softDelete: (table) => resolveSoftDelete(core, table),
    }
    super(ctx, functionKeys(core.schema))
    ctx.executor = this
    this.#core = core
    this.#driver = driver
    this.#scope = scope
    this.#ctx = ctx
    this.#write = writeRoot<WritableDb<S>, D>(ctx)
    this.definition = core.schema as S
    this.dialect = core.given as Dialect<D>
  }

  insertInto<T extends TableNames<S>>(table: T): InsertBuilder<WritableDb<S>, T, D> {
    return this.#write.insertInto(table)
  }

  update<T extends TableNames<S>>(
    table: T,
  ): UpdateBuilder<WritableDb<S>, T, { [K in TableAlias<T>]: SelectRow<WritableDb<S>, T> }, D> {
    return this.#write.update(table)
  }

  deleteFrom<T extends TableNames<S>>(
    table: T,
  ): DeleteBuilder<WritableDb<S>, T, { [K in TableAlias<T>]: SelectRow<WritableDb<S>, T> }, D> {
    return this.#write.deleteFrom(table)
  }

  mergeInto<T extends TableNames<S>>(
    this: Needs<D, "MERGE_STATEMENT", "MERGE">,
    table: T,
  ): MergeTarget<WritableDb<S>, T, D>
  mergeInto(this: unknown, table: string): unknown {
    const write = (this as Sumak<S, D>).#write as unknown as {
      mergeInto(table: string): unknown
    }
    return write.mergeInto(table)
  }

  /** `UPDATE ... SET <deleted column> = ...` for the tables the `softDelete` plugin covers. */
  softDelete<T extends TableNames<S>>(table: T): SoftDeleteBuilder<WritableDb<S>, T, D> {
    return this.#write.softDelete(table)
  }

  restore<T extends TableNames<S>>(table: T): SoftDeleteBuilder<WritableDb<S>, T, D> {
    return this.#write.restore(table)
  }

  /** `(VALUES ...) AS alias(col, ...)` as a source for `selectFrom()` and the joins. */
  values: typeof values = values

  /** `FROM GRAPH_TABLE(...)` (SQL:2023) or `cypher(...)` (Apache AGE) as a source. */
  graphTable(graph: string): GraphTable<Readonly<Record<string, unknown>>> {
    return graphTable(graph)
  }

  /**
   * A statement written as an `sql` template, parameterized and run through the same pipeline. A
   * query, a condition or another template embeds as it does in `sql`.
   *
   * @example
   * ```ts
   * const adult = sql`age >= ${18}`
   * db.raw`SELECT name FROM users WHERE ${adult} AND id = ${10n}`.toSQL()
   * // SELECT name FROM users WHERE age >= $1 AND id = $2
   * // params: [18, "10"]
   * ```
   */
  raw<R extends Readonly<Record<string, unknown>> = Row>(
    strings: TemplateStringsArray,
    ...bound: Interpolated[]
  ): RawStatement<R> {
    const node = sql(strings, ...bound).node as ExpressionNode
    return new RawStatement<R>(this.#ctx, node)
  }

  /**
   * Run a block inside a database transaction; commits when it resolves, rolls back when it
   * throws. The callback gets the same typed object, bound to the transaction's connection and with
   * `afterCommit()` and `afterRollback()`; it refuses every call once the block has ended. Called on
   * that object, it opens a savepoint.
   * `label` names the transaction's own events, not the statements in it. `timeoutMs` limits the
   * whole transaction, from this call: past it nothing is committed.
   *
   * ```ts
   * await db.transaction(
   *   async (trx) => {
   *     await trx.insertInto("users").values({ name: "Ada", email: "ada@example.com" }).exec()
   *   },
   *   { isolation: "SERIALIZABLE", timeoutMs: 5000 },
   * )
   * ```
   *
   * `retry` runs the callback again after a deadlock or a serialization failure, each time in a new
   * transaction; `signal` and `timeoutMs` cover all runs and the waits between them.
   */
  async transaction<T>(
    fn: (tx: Transaction<S, D>) => Promise<T>,
    options: TransactionOptions & RunOptions & { readonly retry?: RetryOptions } = {},
  ): Promise<T> {
    const scope = this.#scope
    const scoped = (s: Scope): Promise<T> => fn(new Transaction<S, D>(this.#core, this.#driver, s))
    if (scope && scope.kind !== "pin") {
      return runSavepoint(scope, this.#core.dialect.name, options, this.runContext(), scoped)
    }
    return runTransaction({
      driver: scope ? scope.driver : this.#open(),
      pin: scope,
      dialect: this.#core.dialect.name,
      options,
      context: this.runContext(),
      fn: scoped,
    })
  }

  /**
   * Begin a transaction and hand it over as an object, for code that cannot be one callback. The
   * object is the typed database on the transaction's connection with `commit()`, `rollback()` and
   * named savepoints. `await using` rolls back at the end of the block unless one of the two was
   * called; without it, call one of them, or the connection is never given back. Takes the options
   * of `transaction()` except `retry`. Inside a transaction, use `trx.transaction()` or
   * `trx.savepoint()`.
   *
   * ```ts
   * await using trx = await db.startTransaction({ isolation: "SERIALIZABLE" })
   * await trx.insertInto("users").values({ name: "Ada", email: "ada@example.com" }).exec()
   * await trx.commit()
   * ```
   */
  async startTransaction(
    options: TransactionOptions & RunOptions = {},
  ): Promise<ControlledTransaction<S, D>> {
    const pin = this.#scope
    if (pin && pin.kind !== "pin") {
      pin.check()
      throw new InvalidArgumentError(
        "startTransaction() cannot begin inside a transaction; use trx.transaction() for a savepoint.",
      )
    }
    const { scope, control } = await startControlled({
      driver: pin ? pin.driver : this.#open(),
      pin,
      dialect: this.#core.dialect.name,
      options,
      context: this.runContext(),
    })
    return new ControlledTransaction<S, D>(this.#core, this.#driver, scope, control)
  }

  /**
   * Runs several statements as one: all of them take effect or none does. Resolves their results
   * in order, the rows of a select or of a write with `.returning(...)`, and `{ affected }` of any
   * other write. Every statement is compiled before the first is sent.
   *
   * A driver that can send them together does; any other runs them one after the other in a
   * transaction, or in a savepoint inside one. When one fails, `DbError.batchIndex` is its position.
   *
   * ```ts
   * const [ids, renamed] = await db.batch([
   *   db.insertInto("users").values({ name: "Ada", email: "ada@example.com" }).returning("id"),
   *   db.update("users").set({ name: "Bob" }).where(({ users }) => users.id.eq(1)),
   * ])
   * console.log(ids[0]?.id, renamed.affected)
   * // INSERT INTO "users" ("name", "email") VALUES ($1, $2) RETURNING "id"
   * // UPDATE "users" SET "name" = $1 WHERE ("id" = $2)
   * ```
   */
  async batch<const T extends readonly BatchItem[]>(
    items: T,
    options: BatchOptions = {},
  ): Promise<BatchResults<T>> {
    if (items.length === 0) return [] as unknown as BatchResults<T>
    assertBatches(this.driver())
    return (await this.runAll(batchCalls(items), options)) as BatchResults<T>
  }

  /**
   * Inserts any number of rows, split into as few statements as the database's limits allow. All
   * rows are written or none: more than one statement runs in a transaction, or in a savepoint
   * inside one. `rows: []` sends nothing.
   *
   * ```ts
   * const people = Array.from({ length: 50_000 }, (_, i) => ({
   *   name: `User ${i}`,
   *   email: `user${i}@example.com`,
   * }))
   * const { affected } = await db.insertMany("users", people).exec()
   * const ids = await db.insertMany("users", people, { chunkSize: 1000 }).returning("id").many()
   * ```
   */
  insertMany<T extends TableNames<S>>(
    table: T,
    rows: readonly InsertRow<WritableDb<S>[T]>[],
    options: InsertManyOptions = {},
  ): InsertManyBuilder<WritableDb<S>, T, D> {
    return insertMany<WritableDb<S>, T, D>(this.#ctx, table, rows, options)
  }

  /**
   * Writes the rows of an iterable or an async iterable, reading it only as fast as the database
   * takes them. The columns are those of the first row, and every row must have the same. All rows
   * are written or none, also when the source throws, whose error comes back unchanged.
   *
   * `pgDriver(pool, { copyFrom })` sends them with `COPY … FROM STDIN`; any other driver inserts
   * them chunk by chunk in one transaction, or in a savepoint inside one. The plugins see the rows
   * as an INSERT, and a value that is an SQL expression is refused.
   *
   * In a transaction with `retry`, make the source inside the callback: a generator or a stream that
   * an earlier run has read is refused.
   *
   * Do not read the source from the connection the rows are written to, such as the transaction
   * itself or another query of a single-connection driver: each would wait for the other.
   *
   * ```ts
   * async function* people() {
   *   for (let i = 0; i < 100_000; i++) {
   *     yield { name: `User ${i}`, email: `user${i}@example.com` }
   *   }
   * }
   * const { rows, method } = await db.copyInto("users", people(), { timeoutMs: 60_000 })
   * console.log(rows, method)
   * // COPY "users" ("name", "email") FROM STDIN
   * ```
   */
  async copyInto<T extends TableNames<S>>(
    table: T,
    rows: Iterable<InsertRow<WritableDb<S>[T]>> | AsyncIterable<InsertRow<WritableDb<S>[T]>>,
    options: RunOptions = {},
  ): Promise<CopyResult> {
    const kind = this.#scope?.kind
    return await copyInto(this.#ctx, table, rows, options, {
      driver: this.driver(),
      context: this.runContext(),
      nested: kind === "transaction" || kind === "savepoint",
      transaction: (fn, own) => this.transaction((trx) => fn(trx.driver(), trx.runContext()), own),
      runAll: (calls, own) => this.runAll(calls, own),
    })
  }

  /** @internal Runs compiled statements as one unit, on the instance's connection if it has one. */
  async runAll(calls: readonly StatementCall[], options: BatchOptions = {}): Promise<unknown[]> {
    const scope = this.#scope
    const driver = this.driver()
    assertBatches(driver)
    const { signal, timeoutMs, label, ...transaction } = options
    // Driver.batch() has no way to take settings, and a policy that reads them must not miss them.
    const settings = (transaction as TransactionOptions).settings
    if (!scope && driver.batch && settings === undefined) {
      assertTransactionOptions(this.#core.dialect.name, transaction)
      assertIsolation(driver, transaction.isolation)
      return await runDriverBatch(
        driver as Driver & Required<Pick<Driver, "batch">>,
        calls,
        options,
        this.runContext(),
      )
    }
    const run = (own: RunOptions, all: TransactionOptions & RunOptions): Promise<unknown[]> =>
      this.transaction((trx) => runSequence(trx.driver(), calls, own, trx.runContext()), all)
    const named = label === undefined ? {} : { label }
    if (!scope || scope.kind === "pin") return await run(named, options)
    // A savepoint takes no options, so its statements share the clock and the signal.
    assertTimeout(timeoutMs)
    if (timeoutMs) assertTimeouts(driver)
    const limit = startLimit({ signal, timeoutMs: timeoutMs ?? 0, label, scope: "transaction" })
    try {
      return await run(
        { ...named, ...(limit.signal === undefined ? {} : { signal: limit.signal }) },
        transaction,
      )
    } finally {
      limit.dispose()
    }
  }

  /**
   * Run a block on one connection without a transaction; the callback gets the same typed object,
   * bound to that connection until the block settles. Inside a transaction it is the transaction's
   * own object.
   */
  async connection<T>(
    fn: (conn: Sumak<S, D>) => Promise<T>,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<T> {
    if (this.#scope) {
      this.#scope.check()
      return fn(this)
    }
    return runPinned(this.#open(), options.signal, this.runContext(), (s) =>
      fn(new Sumak<S, D>(this.#core, this.#driver, s)),
    )
  }

  /**
   * Listens to a channel of PostgreSQL. Resolves once the server has the `LISTEN`: everything
   * committed from then on is read, and nothing from before. Needs a driver whose
   * `capabilities.listen` is true, and holds a connection of it until the listener is closed.
   * `signal` ends it with `AbortError`, `db.close()` with `ConnectionClosedError`, and a lost
   * connection with a `DbError` of kind `"connection"`; it is not opened again by itself.
   * At most `maxWaiting` messages wait to be read, 10,000 unless you say otherwise. One more ends
   * the listener: the loop reads those that waited, then throws `ConnectionClosedError`.
   *
   * ```ts
   * const stop = new AbortController()
   * for await (const { payload } of await db.listen("posts_changed", { signal: stop.signal })) {
   *   console.log(payload)
   * }
   * // LISTEN "posts_changed"
   * ```
   *
   * A message is sent with `pg_notify`, and in a transaction at its COMMIT:
   *
   * ```ts
   * await db.raw`SELECT pg_notify(${"posts_changed"}, ${"42"})`.many()
   * // SELECT pg_notify($1, $2)
   * // params: ["posts_changed", "42"]
   * ```
   */
  listen(
    this: Needs<D, "PUBSUB", "LISTEN">,
    channel: string,
    options?: { readonly signal?: AbortSignal; readonly maxWaiting?: number },
  ): Promise<ChannelListener>
  async listen(
    this: unknown,
    channel: string,
    options: { readonly signal?: AbortSignal; readonly maxWaiting?: number } = {},
  ): Promise<ChannelListener> {
    const db = this as Sumak<S, D>
    assertDef(db.#core.given, PUBSUB)
    if (db.#scope) {
      db.#scope.check()
      throw new InvalidArgumentError(
        "listen() needs a connection of its own; call it on the instance sumak() returned.",
      )
    }
    return ChannelListener.open(db.#open(), channel, options, db.runContext())
  }

  /**
   * Closes the driver, and with it the pool or connection it was given, once. From then on every
   * instance built on that driver rejects with `ConnectionClosedError`. sumak does not wait for
   * calls in flight; the client does what its own `end()` or `close()` does. On the instance of a
   * transaction or of `db.connection()` it rejects with `TransactionCloseError`.
   *
   * ```ts
   * await db.close()
   * ```
   */
  close(): Promise<void> {
    if (this.#scope) return Promise.reject(new TransactionCloseError())
    return this.#driver ? closeDriver(this.#driver) : Promise.resolve()
  }

  /** `await using db = sumak(...)` calls `close()` at the end of the block. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close()
  }

  #open(): Driver {
    if (!this.#driver) throw new MissingDriverError()
    assertOpen(this.#driver)
    return this.#driver
  }

  /** A new instance with more plugins; this one is unchanged. */
  use(...plugins: SumakPlugin[]): Sumak<S, D> {
    const adopted = adoptPlugins(this.#core.schema, plugins)
    const core = rebuild(this.#core, [...this.#core.plugins, ...adopted], this.#core.hooks.fork())
    runSetup(core, adopted)
    return this.#on(core)
  }

  /** A new instance whose unqualified table names are prefixed with `schema`; `"audit.logs"` is left alone. */
  withSchema(schema: string): Sumak<S, D> {
    const core = rebuild(
      this.#core,
      [...this.#core.plugins, new WithSchemaPlugin(schema)],
      this.#core.hooks,
    )
    return this.#on(core)
  }

  /**
   * A new instance on the same driver that carries `context`, such as the current request's user.
   * Plugin functions get it (`tenantId`, `ability`, `userId`, `defaults`), and so do hooks and
   * events, as `context`. Its transactions and what `use()` and `withSchema()` make of it keep it.
   * Hooks are shared with this instance. Making one costs no connection, so make one per request.
   *
   * ```ts
   * import { multiTenant, sumak } from "sumak"
   * import { pgDialect } from "sumak/pg"
   *
   * const app = sumak({
   *   dialect: pgDialect(),
   *   schema,
   *   plugins: [multiTenant({ tables: ["users"], tenantId: (ctx) => ctx.tenantId })],
   * })
   * app.withContext({ tenantId: 7 }).selectFrom("users").select("id").toSQL().params // [7]
   * ```
   */
  withContext(context: unknown): Sumak<S, D> {
    return this.#on({ ...this.#core, context })
  }

  #on(core: Core): Sumak<S, D> {
    const scope = this.#scope
    return scope === undefined || scope.kind === "pin"
      ? new Sumak<S, D>(core, this.#driver, scope)
      : new Transaction<S, D>(core, this.#driver, scope)
  }

  /** Register a hook handler. Returns the function that removes it. */
  hook<K extends HookName>(name: K, handler: SumakHooks[K]): () => void {
    return this.#core.hooks.hook(name, handler)
  }

  /**
   * Bind a query compiled elsewhere to this instance. Inside a transaction that is what sends it
   * down the transaction's connection instead of the pool.
   */
  prepared<P extends Record<string, unknown>, R>(
    query: CompiledQueryFn<P, R>,
  ): CompiledQueryFn<P, R> {
    return compiledFor<P, R>(
      query.node,
      "db.prepared()",
      this.#core.dialect.createPrinter(),
      (node, binding) => compileNode(this.#core, node, binding),
      this,
      rowSchemaOf(query),
    )
  }

  /** Compile an AST node through hooks, opt-in rules, plugins, normalisation and the printer. */
  compile(node: ASTNode | TclNode): CompiledQuery {
    return compileNode(this.#core, node)
  }

  driver(): Driver {
    if (this.#scope) return this.#scope.facade
    return gatedDriver(this.#open())
  }

  driverOrNull(): Driver | undefined {
    if (this.#scope) return this.#scope.facade
    return this.#driver && this.#open()
  }

  dialectName(): D {
    return this.#core.dialect.name as D
  }

  transactionalDdl(): boolean {
    return this.#core.dialect.transactionalDdl
  }

  /** Every listener in order (`onQuery`, the plugins', `log`) as one that never throws. */
  onQuery(): OnQueryListener | undefined {
    const core = this.#core
    if (core.combinedOnQuery) return core.combinedOnQuery
    const listeners = [core.onQuery, ...core.pluginOnQuery, core.log].filter(
      (listener) => listener !== undefined,
    )
    if (listeners.length === 0) return undefined
    const combined: OnQueryListener = (event) => {
      for (const listener of listeners) core.guard.run(listener, event, () => listener(event))
    }
    core.combinedOnQuery = combined
    return combined
  }

  /** @internal What this instance adds to the statements it runs. */
  runContext(): RunContext {
    const core = this.#core
    const scope = this.#scope
    return {
      emit: this.onQuery(),
      engine: core.dialect.engine,
      target: core.target,
      sqlComments: core.sqlComments,
      hidesParams: core.hidesParams,
      txId: scope?.tx?.id,
      depth: scope?.depth ?? 0,
      attempt: scope?.tx?.attempt ?? 1,
      timeoutMs: core.timeoutMs,
      errors: core.errors,
      columnKeys: core.columnKeys,
      context: core.context,
    }
  }

  /** @internal What `withReplicas()` builds its instances from. */
  internals(): {
    readonly core: Core
    readonly driver: Driver | undefined
    readonly ctx: QueryContext
    readonly scoped: boolean
  } {
    return {
      core: this.#core,
      driver: this.#driver,
      ctx: this.#ctx,
      scoped: this.#scope !== undefined,
    }
  }

  /** @internal The tables a plugin filters by row, which a SQL file must not bypass. */
  rowScopes(): readonly { readonly plugin: string; readonly tables: readonly string[] }[] {
    return this.#core.plugins.flatMap((plugin) => plugin.rowScope ?? [])
  }

  /** What decoding the rows of `node` needs; `undefined` when its rows pass through. */
  resultPlan(node: ASTNode): ResultPlan | undefined {
    let plan = this.#plans.get(node)
    if (plan === undefined) {
      const { schema, dialect } = this.#core
      plan = buildResultPlan(node, schema.normalized, dialect.name, {
        mariadb: dialect.engine === "mariadb",
      })
      this.#plans.set(node, plan)
    }
    const { columns, aggregates, json } = plan
    return columns.length === 0 && aggregates === undefined && json === undefined ? undefined : plan
  }

  /** The per-row result plugins on the rows inside nested columns; hooks see the outer rows only. */
  transformNested(
    rows: Row[],
    nested: readonly NestedPlan[],
    sources: OutputSources | undefined,
  ): void {
    this.#core.manager.transformNested(rows, nested, sources, (plan, outputSources) => {
      let ctx = this.#contexts.get(plan)
      if (ctx === undefined) {
        ctx = deriveResultContext(deepFreeze(plan.query), schemaTableKeys(this.#core.schema))
        if (outputSources !== undefined) ctx = { ...ctx, outputSources }
        const { context } = this.#core
        if (context !== undefined) ctx = { ...ctx, context }
        this.#contexts.set(plan, ctx)
      }
      return ctx
    })
  }

  /** Which columns each output of `node` reads; `undefined` unless a plugin needs it. */
  outputSources(node: ASTNode): OutputSources | undefined {
    if (!this.#core.manager.needsOutputSources()) return undefined
    let sources = this.#sources.get(node)
    if (sources === undefined) {
      sources = buildOutputSources(node, this.#core.schema.normalized) ?? NO_SOURCES
      this.#sources.set(node, sources)
    }
    return sources === NO_SOURCES ? undefined : sources
  }

  assertStreamable(): void {
    this.#core.manager.assertStreamable()
  }

  /** @internal Whether a plugin or a hook may read or change the rows. */
  readsResults(): boolean {
    const { plugins, hooks } = this.#core
    return plugins.length > 0 || hooks.hasHook("result:transform")
  }

  /** Rows through the plugins' and hooks' `transformResult`. */
  transformResult(rows: Row[], ctx?: ResultContext): Row[] {
    if (!this.readsResults()) return rows
    const { context } = this.#core
    if (ctx?.node !== undefined) deepFreeze(ctx.node)
    const given = context === undefined ? ctx : { ...ctx, context }
    let result = this.#core.manager.transformResult(rows, given)
    const hooked = this.#core.hooks.callHook("result:transform", result, given)
    if (hooked) result = hooked
    return result
  }

  /** Run a compiled query through the driver and the result pipeline. */
  async executeCompiled(query: CompiledQuery, options?: RunOptions): Promise<Row[]> {
    const guarded = query.sql.startsWith(GUARD_PREFIX)
    const transform = (rows: Row[]): Row[] => {
      if (guarded) for (const row of rows) delete row[PACKET_COLUMN]
      return this.transformResult(rows)
    }
    return await runQuery(this.driver(), query, transform, options, this.runContext())
  }

  /** Run a compiled statement that returns no rows. */
  async executeCompiledNoRows(query: CompiledQuery, options?: RunOptions): Promise<ExecuteResult> {
    return await runExecute(this.driver(), query, options, this.runContext())
  }
}

/**
 * What the callback of `db.transaction()` receives: the typed database on the transaction's
 * connection. It refuses every call once its block has ended.
 *
 * ```ts
 * import type { Transaction } from "sumak"
 *
 * declare function sendWelcome(email: string): Promise<void>
 *
 * async function signUp(trx: Transaction<typeof schema, "pg">, name: string, email: string) {
 *   await trx.insertInto("users").values({ name, email }).exec()
 *   trx.afterCommit(() => sendWelcome(email))
 * }
 * ```
 */
export class Transaction<S extends AnySchema, D extends SQLDialect = SQLDialect> extends Sumak<
  S,
  D
> {
  readonly #scope: Scope

  /** @internal Use `db.transaction()`. */
  constructor(core: Core, driver: Driver | undefined, scope: Scope) {
    super(core, driver, scope)
    this.#scope = scope
  }

  /**
   * Runs `fn` once the outermost transaction has committed and its connection is free again. The
   * callbacks run one at a time in the order they were registered, and `db.transaction()` resolves
   * after the last one. A savepoint that rolls back drops its own. What `fn` throws changes nothing:
   * it is an `error` event with `txPhase: "after-commit"`, or `console.error` without a listener.
   *
   * ```ts
   * declare function enqueue(job: string, id: number): Promise<void>
   *
   * await db.transaction(async (trx) => {
   *   const user = await trx
   *     .insertInto("users")
   *     .values({ name: "Ada", email: "ada@example.com" })
   *     .returning("id")
   *     .one()
   *   trx.afterCommit(() => enqueue("welcome", user.id))
   * })
   * ```
   */
  afterCommit(fn: () => unknown): void {
    this.#scope.check()
    this.#scope.callbacks.afterCommit(fn)
  }

  /**
   * Runs `fn` once the transaction, or the savepoint this object belongs to, has rolled back.
   * Neither list runs when the connection was lost during COMMIT, because the outcome is unknown.
   *
   * ```ts
   * declare function removeUpload(key: string): Promise<void>
   *
   * await db.transaction(async (trx) => {
   *   trx.afterRollback(() => removeUpload("avatars/1.webp"))
   *   await trx.update("users").set({ bio: "new" }).where(({ users }) => users.id.eq(1)).exec()
   * })
   * ```
   */
  afterRollback(fn: () => unknown): void {
    this.#scope.check()
    this.#scope.callbacks.afterRollback(fn)
  }

  override use(...plugins: SumakPlugin[]): Transaction<S, D> {
    return super.use(...plugins) as Transaction<S, D>
  }

  override withSchema(schema: string): Transaction<S, D> {
    return super.withSchema(schema) as Transaction<S, D>
  }

  override withContext(context: unknown): Transaction<S, D> {
    return super.withContext(context) as Transaction<S, D>
  }
}

/**
 * What `db.startTransaction()` resolves: a {@link Transaction} that ends when you say so.
 *
 * ```ts
 * import type { ControlledTransaction } from "sumak"
 *
 * async function addAll(trx: ControlledTransaction<typeof schema, "pg">, titles: string[]) {
 *   for (const title of titles) {
 *     await trx.savepoint("post")
 *     try {
 *       await trx.insertInto("posts").values({ userId: 1, title }).exec()
 *     } catch {
 *       await trx.rollbackTo("post")
 *     }
 *   }
 *   await trx.commit()
 * }
 * ```
 */
export class ControlledTransaction<
  S extends AnySchema,
  D extends SQLDialect = SQLDialect,
> extends Transaction<S, D> {
  readonly #control: TransactionControl

  /** @internal Use `db.startTransaction()`. */
  constructor(core: Core, driver: Driver | undefined, scope: Scope, control: TransactionControl) {
    super(core, driver, scope)
    this.#control = control
  }

  /**
   * Commits; resolves after COMMIT and the `afterCommit()` callbacks. Rejects, with the transaction
   * rolled back, for everything `db.transaction()` rejects for. The object is closed either way.
   */
  commit(): Promise<void> {
    return this.#control.commit()
  }

  /** Rolls back; resolves after ROLLBACK and the `afterRollback()` callbacks. */
  rollback(): Promise<void> {
    return this.#control.rollback()
  }

  /**
   * Opens a savepoint. The name is letters, digits and underscores, does not start with a digit
   * and does not start with `sumak_sp_`.
   */
  savepoint(name: string): Promise<void> {
    return this.#control.savepoint(name, this.runContext())
  }

  /**
   * Undoes what was done since `savepoint(name)`, which stays open. `afterCommit()` callbacks
   * registered since then are dropped and the `afterRollback()` ones run.
   */
  rollbackTo(name: string): Promise<void> {
    return this.#control.rollbackTo(name, this.runContext())
  }

  /** Forgets a savepoint and keeps its work. Sends nothing on SQL Server, which has no RELEASE. */
  release(name: string): Promise<void> {
    return this.#control.release(name, this.runContext())
  }

  /** Rolls back unless `commit()` or `rollback()` was called. */
  override [Symbol.asyncDispose](): Promise<void> {
    return this.#control.dispose()
  }
}

const NO_SOURCES: OutputSources = Object.freeze({ outputs: Object.freeze({}), unnamed: [] })

function resolveSoftDelete(core: Core, table: string) {
  const cfg = core.manager.softDeleteConfig()
  if (!cfg) {
    throw new InvalidConfigError(
      `db.softDelete()/restore() requires the softDelete plugin to be registered.\n` +
        `  Add it in sumak({ plugins: [softDelete({ tables: ["${table}"] })] }).`,
    )
  }
  if (!cfg.tables.has(table)) {
    throw new InvalidConfigError(
      `Table "${table}" is not configured for soft-delete.\n` +
        `  Add it to softDelete({ tables: [...] }); currently configured: ` +
        `[${[...cfg.tables].map((t) => `"${t}"`).join(", ")}].`,
    )
  }
  return { column: cfg.column, flag: cfg.flag, start: cfg.start }
}

/** Whether a hook, a rule or a plugin that is not declared structural is handed the statements. */
function seesStatements({ optimize, manager, hooks }: Core): boolean {
  return (
    optimize !== undefined || (manager.rewrites() && !manager.structural) || hooks.hasCompileHooks()
  )
}

/**
 * Everything before the printer: hooks, rules, plugins, normalisation and the schema's names. With
 * `alias` the columns lose that qualifier, which hooks, rules and plugins would still see. With
 * `printed` the statement goes to the printer only: what is made for its parameters is frozen when a
 * `query:after` hook gets to see it.
 */
function lower(
  core: Core,
  node: ASTNode,
  binding?: Binding,
  alias?: string,
  printed = false,
): ASTNode {
  let ast = runBeforeHooks(core, node)
  if (core.optimize) ast = optimize(ast, core.optimize)
  if (core.manager.rewrites()) {
    const scoped = ast
    ast = withBinding(
      binding,
      () => core.manager.transformNode(scoped),
      core.context,
      core.errors?.params === true,
    )
  }
  if (core.normalize !== false) ast = normalizeQuery(ast, core.normalize)

  assertFiltersRows(ast, core.dialect.name)
  const annotated = annotateParams(
    ast,
    core.schema.normalized,
    core.dialect.name,
    core.hidesParams,
    core.inList,
    core.dialect.engine === "mariadb",
    core.castParams,
    alias,
    !printed || core.hooks.hasHook("query:after"),
  )
  ast = mapNames(annotated.node, nameMapOf(core.schema), annotated.functions)
  return withCatalogs(ast, core.schema.normalized)
}

/** Compiles the node of a builder. */
function compileBuilt(
  core: Core,
  node: ASTNode,
  binding?: Binding,
  options?: PrintOptions,
): CompiledQuery {
  if (binding === undefined && options?.pretty !== true && options?.inline !== true) {
    return compileKept(core, new Draft(node))
  }
  return compileWith(core, seesStatements(core) ? deepFreeze(node) : node, binding, options)
}

/** Compiles the statement of a builder, whose text is reused when nothing outside sumak sees it. */
function compileKept(core: Core, draft: Draft): CompiledQuery {
  if (seesStatements(core)) return compileWith(core, deepFreeze(draft.node))
  const { statements } = core
  if (core.inList === "array" || inNestedStatement() || statements.owner !== core.manager) {
    return compileUnseen(core, draft)
  }
  core.assertAllowed?.(draft.raw)
  return statements.compile(draft, (d, bound) => compileUnseen(core, d, bound), core.context)
}

/** Compiles a statement no code outside sumak sees; a plugin still gets it without the qualifier. */
function compileUnseen(core: Core, draft: Draft, bound?: BoundParams): CompiledQuery {
  return core.manager.rewrites()
    ? compileWith(core, draft.node, bound?.binding, undefined, bound)
    : compileWith(core, draft.raw, undefined, undefined, bound, draft.alias)
}

/** Compiles a node that code outside sumak hands over, which a type cast can make any node. */
function compileNode(core: Core, node: ASTNode | TclNode, binding?: Binding): CompiledQuery {
  if (DDL_NODE_TYPE.test(node.type)) {
    throw new InvalidArgumentError(
      `db.compile() takes query and transaction nodes; compile a "${node.type}" node with compileDDL(db, node) from "sumak/ddl".`,
    )
  }
  if (typeof node.type === "string" && node.type.startsWith("tcl_")) {
    const tcl = node as TclNode
    return describeStatement(
      new TclPrinter(core.dialect.name, core.dialect).print(tcl),
      new StatementInfo(tcl),
    )
  }
  return compileWith(core, node as ASTNode, binding)
}

function compileWith(
  core: Core,
  node: ASTNode,
  binding?: Binding,
  options?: PrintOptions,
  bound?: BoundParams,
  alias?: string,
): CompiledQuery {
  const ast = lower(core, node, binding, alias, true)
  core.assertAllowed?.(ast)
  const printer = core.dialect.createPrinter()
  if (bound !== undefined) printer.bound = []
  const printed = printer.print(ast, options)
  if (bound !== undefined) bound.nodes = printer.bound
  // Its text holds the values: a hook that logs statements must not see it.
  if (options?.inline === true) return printed
  const info = new StatementInfo(
    ast,
    core.hidesParams ? (printer.visibleParams ?? new Set()) : undefined,
  )
  const query = describeStatement(printed, info)
  if (query.params.length > core.maxParameters) {
    assertParameterCount(query.params.length, core.maxParameters, ast, core.dialect.name)
  }
  if (!core.hooks.hasHook("query:after")) return query
  const after = core.hooks.callHook("query:after", {
    node: ast,
    table: extractTableName(ast, core.schema),
    query,
    ...contextOf(core),
  })
  if (!after || after === query) return query
  return describeStatement(
    after,
    after.params === query.params ? info : info.withoutVisibleParams(),
  )
}

function contextOf(core: Core): { readonly context?: unknown } {
  return core.context === undefined ? {} : { context: core.context }
}

function runBeforeHooks(core: Core, node: ASTNode): ASTNode {
  if (!core.hooks.hasCompileHooks()) return node
  let ast = node
  const given = contextOf(core)
  const table = extractTableName(ast, core.schema)
  switch (ast.type) {
    case "select": {
      const result = core.hooks.callHook("select:before", { node: ast, table, ...given })
      if (result) ast = result
      break
    }
    case "insert": {
      const result = core.hooks.callHook("insert:before", { node: ast, table, ...given })
      if (result) ast = result
      break
    }
    case "update": {
      const result = core.hooks.callHook("update:before", { node: ast, table, ...given })
      if (result) ast = result
      break
    }
    case "delete": {
      const result = core.hooks.callHook("delete:before", { node: ast, table, ...given })
      if (result) ast = result
      break
    }
  }
  const before = core.hooks.callHook("query:before", { node: ast, table, ...given })
  if (before) ast = before
  return ast
}

const DDL_NODE_TYPE =
  /^(?:(?:create|alter|drop|rebuild|refresh|truncate|comment|backfill|fill|reset|lock)_|(?:vacuum|analyze|reindex|copy|listen|unlisten|notify|grant|revoke)$)/

function extractTableName(node: ASTNode, schema: AnySchema): string | undefined {
  const keys = schemaTableKeys(schema)!
  switch (node.type) {
    case "select":
      return node.from?.type === "table_ref" ? tableKey(node.from, keys) : undefined
    case "insert":
    case "update":
    case "delete":
      return tableKey(node.table, keys)
    case "merge":
      return tableKey(node.target, keys)
    default:
      return undefined
  }
}
