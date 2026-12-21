import type { ASTNode, ExpressionNode } from "./ast/nodes.ts"
import type { TclNode } from "./ast/tcl-nodes.ts"
import type { CompiledQueryFn } from "./builder/compiled.ts"
import { compiledFor } from "./builder/runners.ts"
import type { Dialect } from "./dialect/types.ts"
import { assertDriver, assertTimeouts } from "./driver/capabilities.ts"
import { MissingDriverError, runExecute, runQuery } from "./driver/execute.ts"
import type { RunContext, SumakExecutor } from "./driver/execute.ts"
import { isTimeout } from "./driver/limit.ts"
import { ListenerGuard } from "./driver/listeners.ts"
import { logListener } from "./driver/log.ts"
import type { LogOption } from "./driver/log.ts"
import { buildResultPlan } from "./driver/result-plan.ts"
import type { NestedPlan, ResultPlan } from "./driver/result-plan.ts"
import { buildOutputSources } from "./driver/result-sources.ts"
import type { OutputSources } from "./driver/result-sources.ts"
import { rowSchemaOf } from "./driver/row-validation.ts"
import { gatedDriver } from "./driver/scope.ts"
import type { Scope } from "./driver/scope.ts"
import { StatementInfo, describeStatement } from "./driver/statement.ts"
import { runPinned, runSavepoint, runTransaction } from "./driver/transaction.ts"
import type {
  Driver,
  ExecuteResult,
  OnQueryErrorHandler,
  OnQueryListener,
  Row,
  RunOptions,
  TransactionOptions,
} from "./driver/types.ts"
import type { ErrorOptions } from "./driver/wrap-error.ts"
import { InvalidArgumentError, InvalidConfigError } from "./errors.ts"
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
import { SoftDeletePlugin } from "./plugin/soft-delete.ts"
import { schemaTableKeys, tableKey } from "./plugin/table-key.ts"
import type { ResultContext, SumakPlugin } from "./plugin/types.ts"
import { adoptPlugins } from "./plugin/validate-targets.ts"
import { WithSchemaPlugin } from "./plugin/with-schema.ts"
import { TclPrinter } from "./printer/tcl.ts"
import type { PrintOptions } from "./printer/types.ts"
import { withCatalogs } from "./query/catalog-refs.ts"
import type { QueryContext } from "./query/context.ts"
import type { DeleteBuilder } from "./query/delete.ts"
import type { Needs } from "./query/gate.ts"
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
import type { UpdateBuilder } from "./query/update.ts"
import type { SchemaRelations } from "./query/with-relations.ts"
import { writeRoot } from "./query/write-root.ts"
import type { WriteRoot } from "./query/write-root.ts"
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
   * What a failed statement's `DbError` carries: `params` (default false), the caller's stack
   * (`callSite`, default true), or no `DbError` at all (`wrapDriverErrors: false`).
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
      throw new InvalidConfigError(`unknown option "${key}": ${REMOVED_KEYS[key]}`, key)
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
        ? `unknown option "${key}"; the options are ${known.join(", ")}`
        : `unknown option "${key}" (did you mean "${best}"?)`,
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

interface Core {
  readonly dialect: Dialect<SQLDialect>
  readonly schema: AnySchema
  readonly plugins: readonly SumakPlugin[]
  readonly manager: PluginManager
  readonly hooks: Hookable
  readonly normalize: NormalizeOptions | false
  readonly optimize: OptimizeOptions | undefined
  readonly maxParameters: number
  readonly inList: InList
  readonly onQuery: OnQueryListener | undefined
  readonly pluginOnQuery: OnQueryListener[]
  readonly log: OnQueryListener | undefined
  readonly guard: ListenerGuard
  readonly sqlComments: boolean
  readonly hidesParams: boolean
  readonly timeoutMs: number
  readonly errors: ErrorOptions | undefined
  readonly columnKeys: RunContext["columnKeys"]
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
      `maxParameters must be a positive integer, got ${String(config.maxParameters)}.`,
      "maxParameters",
    )
  }
  assertListenerOptions(config)
  if (config.inList !== undefined && config.inList !== "values" && config.inList !== "array") {
    throw new InvalidConfigError(
      `inList must be "values" or "array", got ${JSON.stringify(config.inList)}.`,
      "inList",
    )
  }
  const timeoutMs = config.defaults?.timeoutMs ?? 0
  if (!isTimeout(timeoutMs)) {
    throw new InvalidConfigError(
      `defaults.timeoutMs must be an integer from 0 to 2147483647, got ${String(timeoutMs)}.`,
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
  const core: Core = {
    dialect: config.dialect as Dialect<SQLDialect>,
    schema: config.schema,
    plugins,
    manager: new PluginManager(plugins),
    hooks: new Hookable(),
    normalize:
      config.normalize === false
        ? false
        : typeof config.normalize === "object"
          ? config.normalize
          : {},
    optimize: config.optimize,
    maxParameters: Math.min(
      config.maxParameters ?? config.dialect.capabilities.maxParameters,
      config.driver?.capabilities.maxParameters ?? Infinity,
    ),
    inList: config.inList ?? "values",
    onQuery: config.onQuery,
    pluginOnQuery: [],
    log: logListener(config.log),
    guard: new ListenerGuard(config.onQueryError),
    sqlComments: config.sqlComments === true,
    hidesParams: hasSensitiveColumn(config.schema.normalized),
    timeoutMs,
    errors: config.errors,
    columnKeys: (table, columns) => columnKeysOf(nameMapOf(config.schema), table, columns),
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
  return {
    ...core,
    plugins,
    manager: new PluginManager([...plugins]),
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
      compile: (node, binding, options) => compileWith(core, node, binding, options),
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
    this.dialect = core.dialect as Dialect<D>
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
   * throws. The callback gets the same typed object, bound to the transaction's connection; it
   * refuses every call once the block has ended. Called on that object, it opens a savepoint.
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
   */
  async transaction<T>(
    fn: (tx: Sumak<S, D>) => Promise<T>,
    options: TransactionOptions & RunOptions = {},
  ): Promise<T> {
    const scope = this.#scope
    const scoped = (s: Scope): Promise<T> => fn(new Sumak<S, D>(this.#core, this.#driver, s))
    if (scope && scope.kind !== "pin") {
      return runSavepoint(scope, this.#core.dialect.name, options, this.runContext(), scoped)
    }
    if (!scope && !this.#driver) throw new MissingDriverError()
    return runTransaction({
      driver: scope ? scope.driver : this.#driver!,
      pin: scope,
      dialect: this.#core.dialect.name,
      options,
      context: this.runContext(),
      fn: scoped,
    })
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
    if (!this.#driver) throw new MissingDriverError()
    return runPinned(this.#driver, options.signal, this.runContext(), (s) =>
      fn(new Sumak<S, D>(this.#core, this.#driver, s)),
    )
  }

  /** A new instance with more plugins; this one is unchanged. */
  use(...plugins: SumakPlugin[]): Sumak<S, D> {
    const adopted = adoptPlugins(this.#core.schema, plugins)
    const core = rebuild(this.#core, [...this.#core.plugins, ...adopted], this.#core.hooks.fork())
    runSetup(core, adopted)
    return new Sumak<S, D>(core, this.#driver, this.#scope)
  }

  /** A new instance whose unqualified table names are prefixed with `schema`; `"audit.logs"` is left alone. */
  withSchema(schema: string): Sumak<S, D> {
    const core = rebuild(
      this.#core,
      [...this.#core.plugins, new WithSchemaPlugin(schema)],
      this.#core.hooks,
    )
    return new Sumak<S, D>(core, this.#driver, this.#scope)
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
      (node, binding) => compileWith(this.#core, node, binding),
      this,
      rowSchemaOf(query),
    )
  }

  /** Compile an AST node through hooks, opt-in rules, plugins, normalisation and the printer. */
  compile(node: ASTNode | TclNode): CompiledQuery {
    return compileWith(this.#core, node)
  }

  driver(): Driver {
    if (this.#scope) return this.#scope.facade
    if (!this.#driver) throw new MissingDriverError()
    return gatedDriver(this.#driver)
  }

  driverOrNull(): Driver | undefined {
    return this.#scope ? this.#scope.facade : this.#driver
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
      sqlComments: core.sqlComments,
      hidesParams: core.hidesParams,
      txId: scope?.tx?.id,
      depth: scope?.depth ?? 0,
      attempt: scope?.tx?.attempt ?? 1,
      timeoutMs: core.timeoutMs,
      errors: core.errors,
      columnKeys: core.columnKeys,
    }
  }

  /** What decoding the rows of `node` needs; `undefined` when its rows pass through. */
  resultPlan(node: ASTNode): ResultPlan | undefined {
    let plan = this.#plans.get(node)
    if (plan === undefined) {
      plan = buildResultPlan(node, this.#core.schema.normalized, this.#core.dialect.name, {
        mariadb: this.#core.dialect.engine === "mariadb",
      })
      this.#plans.set(node, plan)
    }
    return plan.columns.length === 0 && plan.aggregates === undefined ? undefined : plan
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
        ctx = deriveResultContext(plan.query, schemaTableKeys(this.#core.schema))
        if (outputSources !== undefined) ctx = { ...ctx, outputSources }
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

  /** Rows through the plugins' and hooks' `transformResult`. */
  transformResult(rows: Row[], ctx?: ResultContext): Row[] {
    let result = this.#core.manager.transformResult(rows, ctx)
    const hooked = this.#core.hooks.callHook("result:transform", result, ctx)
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
    return runQuery(this.driver(), query, transform, options, this.runContext())
  }

  /** Run a compiled statement that returns no rows. */
  async executeCompiledNoRows(query: CompiledQuery, options?: RunOptions): Promise<ExecuteResult> {
    return runExecute(this.driver(), query, options, this.runContext())
  }
}

const NO_SOURCES: OutputSources = Object.freeze({ outputs: Object.freeze({}), unnamed: [] })

function resolveSoftDelete(core: Core, table: string) {
  const plugin = core.manager.getByInstance(SoftDeletePlugin)
  if (!plugin) {
    throw new InvalidConfigError(
      `db.softDelete()/restore() requires the softDelete plugin to be registered.\n` +
        `  Add it in sumak({ plugins: [softDelete({ tables: ["${table}"] })] }).`,
    )
  }
  const cfg = plugin.getConfig()
  if (!cfg.tables.has(table)) {
    throw new InvalidConfigError(
      `Table "${table}" is not configured for soft-delete.\n` +
        `  Add it to softDelete({ tables: [...] }); currently configured: ` +
        `[${[...cfg.tables].map((t) => `"${t}"`).join(", ")}].`,
    )
  }
  return { column: cfg.column, flag: cfg.flag }
}

function compileWith(
  core: Core,
  node: ASTNode | TclNode,
  binding?: Binding,
  options?: PrintOptions,
): CompiledQuery {
  if (DDL_NODE_TYPES.has(node.type)) {
    throw new InvalidArgumentError(
      `db.compile() takes query and transaction nodes; compile a "${node.type}" node with compileDDL(db, node) from "sumak/ddl".`,
    )
  }
  if (typeof node.type === "string" && node.type.startsWith("tcl_")) {
    const tcl = node as TclNode
    return describeStatement(new TclPrinter(core.dialect.name).print(tcl), new StatementInfo(tcl))
  }

  let ast = runBeforeHooks(core, node as ASTNode)
  if (core.optimize) ast = optimize(ast, core.optimize)
  const scoped = ast
  ast = withBinding(binding, () => core.manager.transformNode(scoped))
  if (core.normalize !== false) ast = normalizeQuery(ast, core.normalize)

  assertFiltersRows(ast, core.dialect.name)
  const annotated = annotateParams(
    ast,
    core.schema.normalized,
    core.dialect.name,
    core.hidesParams,
    core.inList,
    core.dialect.engine === "mariadb",
  )
  ast = mapNames(annotated.node, nameMapOf(core.schema), annotated.functions)
  ast = withCatalogs(ast, core.schema.normalized)

  const printer = core.dialect.createPrinter()
  const printed = printer.print(ast, options)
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
  const after = core.hooks.callHook("query:after", {
    node: ast,
    table: extractTableName(ast, core.schema),
    query,
  })
  if (!after || after === query) return query
  return describeStatement(
    after,
    after.params === query.params ? info : info.withoutVisibleParams(),
  )
}

function runBeforeHooks(core: Core, node: ASTNode): ASTNode {
  let ast = node
  const table = extractTableName(ast, core.schema)
  switch (ast.type) {
    case "select": {
      const result = core.hooks.callHook("select:before", { node: ast, table })
      if (result) ast = result
      break
    }
    case "insert": {
      const result = core.hooks.callHook("insert:before", { node: ast, table })
      if (result) ast = result
      break
    }
    case "update": {
      const result = core.hooks.callHook("update:before", { node: ast, table })
      if (result) ast = result
      break
    }
    case "delete": {
      const result = core.hooks.callHook("delete:before", { node: ast, table })
      if (result) ast = result
      break
    }
  }
  const before = core.hooks.callHook("query:before", { node: ast, table })
  if (before) ast = before
  return ast
}

const DDL_NODE_TYPES = new Set<string>([
  "create_table",
  "alter_table",
  "drop_table",
  "create_index",
  "drop_index",
  "create_view",
  "drop_view",
  "refresh_materialized_view",
  "truncate_table",
  "create_schema",
  "drop_schema",
  "comment_on",
  "backfill_column",
  "rebuild_copy",
  "rebuild_sequence",
  "rebuild_object",
  "reset_identity",
  "create_sequence",
  "drop_sequence",
  "alter_sequence",
  "vacuum",
  "analyze",
  "reindex",
  "create_policy",
  "drop_policy",
  "alter_policy",
  "create_extension",
  "drop_extension",
  "create_type_enum",
  "drop_type",
  "create_domain",
  "drop_domain",
  "alter_type_add_value",
  "alter_type_rename",
  "alter_type_rename_value",
  "lock_table",
  "copy",
  "listen",
  "unlisten",
  "notify",
  "create_function",
  "drop_function",
  "create_trigger",
  "drop_trigger",
  "create_role",
  "alter_role",
  "drop_role",
  "grant",
  "revoke",
])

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
