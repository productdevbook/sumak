import type { ASTNode, ExpressionNode } from "./ast/nodes.ts"
import type { TclNode } from "./ast/tcl-nodes.ts"
import type { CompiledQueryFn } from "./builder/compiled.ts"
import { compileQuery } from "./builder/compiled.ts"
import { runnersFor } from "./builder/runners.ts"
import type { Dialect } from "./dialect/types.ts"
import { MissingDriverError, runExecute, runQuery } from "./driver/execute.ts"
import type { SumakExecutor } from "./driver/execute.ts"
import { buildResultPlan } from "./driver/result-plan.ts"
import type { ResultPlan } from "./driver/result-plan.ts"
import { buildOutputSources } from "./driver/result-sources.ts"
import type { OutputSources } from "./driver/result-sources.ts"
import { gatedDriver } from "./driver/scope.ts"
import type { Scope } from "./driver/scope.ts"
import { runPinned, runSavepoint, runTransaction } from "./driver/transaction.ts"
import type {
  Driver,
  ExecuteResult,
  OnQueryListener,
  Row,
  TransactionOptions,
} from "./driver/types.ts"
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
import { SoftDeletePlugin } from "./plugin/soft-delete.ts"
import { schemaTableKeys, tableKey } from "./plugin/table-key.ts"
import type { ResultContext, SumakPlugin } from "./plugin/types.ts"
import { adoptPlugins } from "./plugin/validate-targets.ts"
import { WithSchemaPlugin } from "./plugin/with-schema.ts"
import { TclPrinter } from "./printer/tcl.ts"
import { withCatalogs } from "./query/catalog-refs.ts"
import type { QueryContext } from "./query/context.ts"
import type { DeleteBuilder } from "./query/delete.ts"
import type { Needs } from "./query/gate.ts"
import type { InsertBuilder } from "./query/insert.ts"
import { mapNames } from "./query/map-names.ts"
import type { MergeTarget } from "./query/merge.ts"
import { annotateParams } from "./query/param-codecs.ts"
import { RawStatement } from "./query/raw.ts"
import { SchemaRoot } from "./query/schema-root.ts"
import type { TableAlias } from "./query/select.ts"
import type { SoftDeleteBuilder } from "./query/soft-delete.ts"
import { graphTable, values } from "./query/sources.ts"
import type { GraphTable } from "./query/sources.ts"
import { sql } from "./query/sql.ts"
import type { UpdateBuilder } from "./query/update.ts"
import { writeRoot } from "./query/write-root.ts"
import type { WriteRoot } from "./query/write-root.ts"
import { assertCatalogDialect } from "./schema/catalog.ts"
import { functionKeys, isSchema, nameMapOf } from "./schema/define-schema.ts"
import type { AnySchema } from "./schema/define-schema.ts"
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
   * Called synchronously around every driver call with `{ phase: "start" | "end" | "error", sql,
   * params, durationMs?, rowCount?, error? }`. Errors it throws are swallowed. Default: none
   */
  onQuery?: OnQueryListener
  /** Exact normalisation of the final statement (flatten AND/OR, drop TRUE conjuncts, int32 folding). Default: true */
  normalize?: boolean | NormalizeOptions
  /** Rewrite rules to run on every statement before the plugins. Default: none, no rule runs */
  optimize?: OptimizeOptions
  /**
   * The most values one statement may bind; a longer one throws `ParameterLimitError` when it is
   * compiled. Set it lower for a pooler or proxy that limits less than the database. Default: the
   * database's own limit (PostgreSQL 65535, MySQL and MariaDB 65535, SQLite 32766, SQL Server 2098)
   */
  maxParameters?: number
}

const CONFIG_KEYS: Record<keyof SumakConfig<AnySchema>, true> = {
  dialect: true,
  schema: true,
  plugins: true,
  hooks: true,
  driver: true,
  onQuery: true,
  normalize: true,
  optimize: true,
  maxParameters: true,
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

interface Core {
  readonly dialect: Dialect<SQLDialect>
  readonly schema: AnySchema
  readonly plugins: readonly SumakPlugin[]
  readonly manager: PluginManager
  readonly hooks: Hookable
  readonly normalize: NormalizeOptions | false
  readonly optimize: OptimizeOptions | undefined
  readonly maxParameters: number
  readonly onQuery: OnQueryListener | undefined
  readonly pluginOnQuery: OnQueryListener[]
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
    maxParameters: config.maxParameters ?? config.dialect.capabilities.maxParameters,
    onQuery: config.onQuery,
    pluginOnQuery: [],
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
  extends SchemaRoot<ReadableDb<S>, S["__fns"], D>
  implements SumakExecutor
{
  readonly #core: Core
  readonly #driver: Driver | undefined
  readonly #scope: Scope | undefined
  readonly #write: WriteRoot<WritableDb<S>, D>
  readonly #ctx: QueryContext
  readonly #plans = new WeakMap<ASTNode, ResultPlan>()
  readonly #sources = new WeakMap<ASTNode, OutputSources>()

  /** The `defineSchema()` value this instance was built from. */
  readonly definition: S
  readonly dialect: Dialect<D>

  /** @internal Use `sumak()`. */
  constructor(core: Core, driver?: Driver, scope?: Scope) {
    const ctx: { -readonly [K in keyof QueryContext]: QueryContext[K] } = {
      dialect: core.dialect,
      compile: (node, binding) => compileWith(core, node, binding),
      schema: core.schema,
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

  /** A statement written as an `sql` template, parameterized and run through the same pipeline. */
  raw<R extends Readonly<Record<string, unknown>> = Row>(
    strings: TemplateStringsArray,
    ...bound: (string | number | boolean | Date | null)[]
  ): RawStatement<R> {
    const node = sql(strings, ...bound).node as ExpressionNode
    return new RawStatement<R>(this.#ctx, node)
  }

  /**
   * Run a block inside a database transaction; commits when it resolves, rolls back when it
   * throws. The callback gets the same typed object, bound to the transaction's connection; it
   * refuses every call once the block has ended. Called on that object, it opens a savepoint.
   */
  async transaction<T>(
    fn: (tx: Sumak<S, D>) => Promise<T>,
    options: TransactionOptions & { readonly signal?: AbortSignal } = {},
  ): Promise<T> {
    const scope = this.#scope
    const scoped = (s: Scope): Promise<T> => fn(new Sumak<S, D>(this.#core, this.#driver, s))
    if (scope && scope.kind !== "pin") {
      return runSavepoint(scope, this.#core.dialect.name, options, this.onQuery(), scoped)
    }
    if (!scope && !this.#driver) throw new MissingDriverError()
    return runTransaction({
      driver: scope ? scope.driver : this.#driver!,
      pin: scope,
      dialect: this.#core.dialect.name,
      options,
      listener: this.onQuery(),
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
    return runPinned(this.#driver, options.signal, (s) =>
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
    return compileQuery<P, R>(
      query.node,
      this.#core.dialect.createPrinter(),
      (node, binding) => compileWith(this.#core, node, binding),
      runnersFor<P, R>(this, query.node, this.#core.dialect.createPrinter(), (node, binding) =>
        compileWith(this.#core, node, binding),
      ),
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

  onQuery(): OnQueryListener | undefined {
    const core = this.#core
    if (core.pluginOnQuery.length === 0) return core.onQuery
    if (core.combinedOnQuery) return core.combinedOnQuery
    const own = core.onQuery
    const plugins = core.pluginOnQuery
    const combined: OnQueryListener = (event) => {
      for (const listener of own ? [own, ...plugins] : plugins) {
        try {
          listener(event)
        } catch {
          // Same swallow policy as driver/execute.ts emit().
        }
      }
    }
    core.combinedOnQuery = combined
    return combined
  }

  /** What decoding the rows of `node` needs; `undefined` when its rows pass through. */
  resultPlan(node: ASTNode): ResultPlan | undefined {
    let plan = this.#plans.get(node)
    if (plan === undefined) {
      plan = buildResultPlan(node, this.#core.schema.normalized, this.#core.dialect.name, {
        cutsAggregates: this.#core.dialect.engine === "mariadb",
      })
      this.#plans.set(node, plan)
    }
    return plan.columns.length === 0 && plan.aggregates === undefined ? undefined : plan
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
  async executeCompiled(query: CompiledQuery): Promise<Row[]> {
    const guarded = query.sql.startsWith(GUARD_PREFIX)
    const transform = (rows: Row[]): Row[] => {
      if (guarded) for (const row of rows) delete row[PACKET_COLUMN]
      return this.transformResult(rows)
    }
    return runQuery(this.driver(), query, transform, undefined, this.onQuery())
  }

  /** Run a compiled statement that returns no rows. */
  async executeCompiledNoRows(query: CompiledQuery): Promise<ExecuteResult> {
    return runExecute(this.driver(), query, undefined, this.onQuery())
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

function compileWith(core: Core, node: ASTNode | TclNode, binding?: Binding): CompiledQuery {
  if (DDL_NODE_TYPES.has(node.type)) {
    throw new InvalidArgumentError(
      `db.compile() takes query and transaction nodes; compile a "${node.type}" node with compileDDL(db, node) from "sumak/ddl".`,
    )
  }
  if (typeof node.type === "string" && node.type.startsWith("tcl_")) {
    return new TclPrinter(core.dialect.name).print(node as TclNode)
  }

  let ast = runBeforeHooks(core, node as ASTNode)
  if (core.optimize) ast = optimize(ast, core.optimize)
  const scoped = ast
  ast = withBinding(binding, () => core.manager.transformNode(scoped))
  if (core.normalize !== false) ast = normalizeQuery(ast, core.normalize)

  assertFiltersRows(ast, core.dialect.name)
  ast = annotateParams(ast, core.schema.normalized, core.dialect.name)
  ast = mapNames(ast, nameMapOf(core.schema))
  ast = withCatalogs(ast, core.schema.normalized)

  let query = core.dialect.createPrinter().print(ast)
  if (query.params.length > core.maxParameters) {
    assertParameterCount(query.params.length, core.maxParameters, ast, core.dialect.name)
  }
  const after = core.hooks.callHook("query:after", {
    node: ast,
    table: extractTableName(ast, core.schema),
    query,
  })
  if (after) query = after
  return query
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
