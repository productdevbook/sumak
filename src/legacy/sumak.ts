import type { DDLNode } from "../ast/ddl-nodes.ts"
import type { ASTNode, ExpressionNode, SelectNode, SubqueryNode } from "../ast/nodes.ts"
import type { TclNode } from "../ast/tcl-nodes.ts"
import type { Expression } from "../ast/typed-expression.ts"
import { compileQuery } from "../builder/compiled.ts"
import type { CompiledQueryFn } from "../builder/compiled.ts"
import { SchemaBuilder } from "../builder/ddl/schema-builder.ts"
import { Col } from "../builder/eb.ts"
import { GraphTableBuilder, graphTable } from "../builder/graph-table.ts"
import { runnersFor } from "../builder/runners.ts"
import { SelectBuilder } from "../builder/select.ts"
import { RestoreBuilder, SoftDeleteBuilder } from "../builder/soft-delete.ts"
import type { SoftDeleteConfig } from "../builder/soft-delete.ts"
import { TypedDeleteBuilder } from "../builder/typed-delete.ts"
import { TypedInsertBuilder } from "../builder/typed-insert.ts"
import { TypedMergeBuilder } from "../builder/typed-merge.ts"
import { TypedSelectBuilder } from "../builder/typed-select.ts"
import { TypedUpdateBuilder } from "../builder/typed-update.ts"
import type { Dialect } from "../dialect/types.ts"
import { MissingDriverError, runExecute, runQuery } from "../driver/execute.ts"
import { runInTransaction } from "../driver/transaction.ts"
import type { TransactionOptions } from "../driver/transaction.ts"
import type { Driver, ExecuteResult, OnQueryListener, Row } from "../driver/types.ts"
import { createIndexFromDef, createTableFromSchema, normalizeSchema } from "../migrate/diff.ts"
import type { SchemaDef } from "../migrate/diff.ts"
import { normalizeQuery } from "../normalize/query.ts"
import type { NormalizeOptions } from "../normalize/types.ts"
import { optimize } from "../optimize/optimizer.ts"
import { BUILTIN_RULES } from "../optimize/rules.ts"
import type { OptimizeOptions, RewriteRule } from "../optimize/types.ts"
import { Hookable } from "../plugin/hooks.ts"
import type { HookName, SumakHooks } from "../plugin/hooks.ts"
import { PluginManager } from "../plugin/plugin-manager.ts"
import { SoftDeletePlugin } from "../plugin/soft-delete.ts"
import type { SumakPlugin } from "../plugin/types.ts"
import { DDLPrinter } from "../printer/ddl.ts"
import { TclPrinter } from "../printer/tcl.ts"
import type { Printer } from "../printer/types.ts"
export { SchemaBuilder }
import type { ColumnBuilder } from "../schema/column.ts"
import type { Schema } from "../schema/define-schema.ts"
import type { TableColumns, TablesConfig } from "../schema/schema-types.ts"
import { isNormalizedRecord } from "../schema/table.ts"
import type { NormalizedTable, TableConstraints } from "../schema/table.ts"
import type { SelectRow } from "../schema/types.ts"
import type { CompiledQuery, SQLDialect } from "../types.ts"

export type { TablesConfig }

/**
 * Database type derived from a {@link TablesConfig}. Equivalent to
 * `{ [K in keyof T]: TableColumns<T[K]> }` but kept at top-level so
 * Sumak<T> reads as "DB shaped by T" rather than "DB = mapped type".
 */
type DBFromConfig<T extends TablesConfig> = { [K in keyof T]: TableColumns<T[K]> }

export interface SumakConfig<T extends TablesConfig, D extends SQLDialect = SQLDialect> {
  dialect: Dialect<D>
  tables: T
  plugins?: SumakPlugin[]
  /**
   * Optional database driver — enables `.execute()` / `.one()` /
   * `.many()` / `.first()` / `.exec()` on builders and
   * `db.executeCompiled()` / `db.transaction()` on the sumak instance.
   * Without it, sumak still builds and compiles SQL; you just execute
   * yourself.
   */
  driver?: Driver
  /**
   * Observability listener — called synchronously around every driver
   * call with `{ phase: "start" | "end" | "error", sql, params,
   * durationMs?, rowCount?, error? }`. Thrown errors are swallowed so
   * a logger bug can't take down a query. See {@link OnQueryListener}.
   */
  onQuery?: OnQueryListener
  /** Enable AST normalization (NbE). Default: true */
  normalize?: boolean | NormalizeOptions
  /** Enable AST optimization (rewrite rules). Default: true */
  optimizeQueries?: boolean | OptimizeOptions
  /** Custom rewrite rules (in addition to built-in rules). */
  rules?: RewriteRule[]
}

export interface SumakSchemaConfig<
  T extends TablesConfig,
  D extends SQLDialect = SQLDialect,
> extends Omit<SumakConfig<T, D>, "tables"> {
  schema: Schema<T, any, any>
}

/**
 * Create a fully typed sumak instance.
 *
 * DB type = typeof tables directly. No `InferDB` mapped type.
 * ColumnBuilder carries __select/__insert/__update phantom fields,
 * so SelectType/InsertType/UpdateType resolve via O(1) indexed access
 * instead of conditional type evaluation.
 *
 * ```ts
 * const db = sumak({
 *   dialect: pgDialect(),
 *   tables: {
 *     users: { id: serial(), name: text().notNull() },
 *   },
 * });
 *
 * db.selectFrom("users").select("id", "name")...
 * ```
 */
export function sumak<T extends TablesConfig, D extends SQLDialect = SQLDialect>(
  config: SumakConfig<T, D>,
): Sumak<DBFromConfig<T>, D>
export function sumak<T extends TablesConfig, D extends SQLDialect = SQLDialect>(
  config: SumakSchemaConfig<T, D>,
): Sumak<DBFromConfig<T>, D>
export function sumak<T extends TablesConfig, D extends SQLDialect = SQLDialect>(
  config: SumakConfig<T, D> | SumakSchemaConfig<T, D>,
): Sumak<DBFromConfig<T>, D> {
  const normalized =
    "schema" in config ? config.schema.normalized : normalizeSchema(config.tables as SchemaDef)
  const instance = new Sumak<DBFromConfig<T>, D>(config.dialect, config.plugins ?? [], normalized, {
    normalize: config.normalize,
    optimizeQueries: config.optimizeQueries,
    rules: config.rules,
    driver: config.driver,
    onQuery: config.onQuery,
  })
  if ("schema" in config) instance._declaredSchema = config.schema
  return instance
}

/**
 * Core sumak instance with hook system.
 */
export class Sumak<DB, D extends SQLDialect = SQLDialect> {
  private _dialect: Dialect<D>
  private _plugins: PluginManager
  private _pluginsList: SumakPlugin[]
  private _hooks: Hookable
  private _normalizeOpts: NormalizeOptions | false
  private _optimizeOpts: OptimizeOptions | false
  private _customRules: RewriteRule[]
  private _driver?: Driver
  private _onQuery?: OnQueryListener
  /**
   * Extra `onQuery` listeners attached via plugin `setup()`. The
   * combined listener exposed by {@link onQuery} fans events out to
   * each entry in registration order, after the user-provided
   * `config.onQuery`.
   */
  private _pluginOnQuery: OnQueryListener[] = []
  /** Cached combined listener — recomputed when plugins push. */
  private _combinedOnQuery?: OnQueryListener
  /**
   * Back-compat flat view: table name → columns map. The rest of the
   * codebase (diff, introspect fallback paths, test helpers) reads
   * tables this way, so we keep it synchronous with `_schema`.
   * @internal
   */
  _tables: Record<string, Record<string, ColumnBuilder<any, any, any>>>
  /**
   * Canonical schema metadata: table name → { columns, constraints? }.
   * Carries composite primary keys, table-level uniques / CHECKs, and
   * named FKs that can't live on individual columns.
   * @internal
   */
  _schema: Record<string, NormalizedTable>

  /**
   * The `defineSchema()` value this instance was built from, kept so tooling can read its
   * enums, views, functions, triggers, rls and policies back.
   * @internal
   */
  _declaredSchema?: Schema<any, any, any>

  constructor(
    dialect: Dialect<D>,
    plugins: SumakPlugin[] = [],
    tables:
      | Record<string, Record<string, ColumnBuilder<any, any, any>>>
      | Record<string, NormalizedTable> = {},
    pipelineOpts: {
      normalize?: boolean | NormalizeOptions
      optimizeQueries?: boolean | OptimizeOptions
      rules?: RewriteRule[]
      driver?: Driver
      onQuery?: OnQueryListener
      /**
       * Internal: skip `plugin.setup()` calls when this Sumak is a
       * scoped child (e.g. inside a transaction). The parent already
       * registered the plugin hooks / listeners on the shared
       * registry, and the child inherits them. Re-running setup would
       * double-fire every observer.
       * @internal
       */
      _skipPluginSetup?: boolean
    } = {},
  ) {
    this._dialect = dialect
    this._pluginsList = [...plugins]
    this._plugins = new PluginManager(plugins)
    this._hooks = new Hookable()
    this._schema = normalizeConstructorTables(tables)
    this._tables = Object.fromEntries(Object.entries(this._schema).map(([k, v]) => [k, v.columns]))
    this._driver = pipelineOpts.driver
    this._onQuery = pipelineOpts.onQuery
    this._normalizeOpts =
      pipelineOpts.normalize === false
        ? false
        : typeof pipelineOpts.normalize === "object"
          ? pipelineOpts.normalize
          : {}
    this._optimizeOpts =
      pipelineOpts.optimizeQueries === false
        ? false
        : typeof pipelineOpts.optimizeQueries === "object"
          ? pipelineOpts.optimizeQueries
          : {}
    this._customRules = pipelineOpts.rules ?? []
    // Plugin setup runs after every other Sumak field is wired up so
    // setup handlers can call `hook(...)` / `addOnQuery(...)` and
    // observe the same registry the runtime path uses. Scoped tx
    // children pass `_skipPluginSetup` because the parent already
    // registered the same plugins — re-running setup would double the
    // listeners and emit each event twice.
    if (!pipelineOpts._skipPluginSetup) {
      for (const p of this._pluginsList) {
        if (p.setup) {
          p.setup({
            hook: (name, handler) => this._hooks.hook(name, handler),
            addOnQuery: (listener) => {
              this._pluginOnQuery.push(listener)
              this._combinedOnQuery = undefined
            },
          })
        }
      }
    }
  }

  /**
   * Returns the configured driver, or throws {@link MissingDriverError}
   * if the sumak instance was built without one. Used by the execute
   * helpers on builders — most callers should use those instead.
   */
  driver(): Driver {
    if (!this._driver) throw new MissingDriverError()
    return this._driver
  }

  /**
   * The active SQL dialect (`"pg" | "mysql" | "sqlite" | "mssql"`).
   * Exposed so tooling built on top of sumak (migration runner,
   * introspector routing, CLI arg echo, etc.) can branch on the
   * dialect without reaching into private fields.
   */
  dialectName(): SQLDialect {
    return this._dialect.name
  }

  /**
   * Like {@link driver} but returns `undefined` instead of throwing.
   * Useful for code paths that optionally execute.
   */
  driverOrNull(): Driver | undefined {
    return this._driver
  }

  /**
   * Expose the configured observability listener to the execute
   * helpers. `undefined` when none is set; callers should short-circuit
   * without emitting anything.
   *
   * When a plugin has appended its own listener via
   * `setup({ addOnQuery })`, the returned function fans events out to
   * the user-provided listener first, then to each plugin listener in
   * registration order. Thrown errors from any listener are swallowed
   * so an observability bug never takes down a query.
   */
  onQuery(): OnQueryListener | undefined {
    if (this._pluginOnQuery.length === 0) return this._onQuery
    if (this._combinedOnQuery) return this._combinedOnQuery
    const own = this._onQuery
    const plugins = this._pluginOnQuery
    const combined: OnQueryListener = (event) => {
      if (own) {
        try {
          own(event)
        } catch {
          // Same swallow policy as driver/execute.ts emit().
        }
      }
      for (const l of plugins) {
        try {
          l(event)
        } catch {
          // Same swallow policy as driver/execute.ts emit().
        }
      }
    }
    this._combinedOnQuery = combined
    return combined
  }

  /**
   * Run an already-compiled query through the configured driver and
   * apply `result:transform` plugins + hooks to the rows. Thin
   * convenience on top of `driver().query(sql, params)` that closes the
   * loop with sumak's result pipeline.
   */
  async executeCompiled(query: CompiledQuery): Promise<Row[]> {
    const rows = await runQuery(
      this.driver(),
      query,
      (r) => this.transformResult(r) as Row[],
      undefined,
      this.onQuery(),
    )
    return rows
  }

  /**
   * Fire-and-forget variant: run a compiled statement that returns no
   * rows (INSERT/UPDATE/DELETE without RETURNING, DDL, TCL). Returns
   * `{ affected: number }`.
   */
  async executeCompiledNoRows(query: CompiledQuery): Promise<ExecuteResult> {
    return runExecute(this.driver(), query, undefined, this.onQuery())
  }

  /**
   * Run a block inside a database transaction.
   *
   * ```ts
   * const user = await db.transaction(async (tx) => {
   *   const u = await tx.insertInto("users").values({ name: "Alice" }).returningAll().one()
   *   await tx.insertInto("audit_log").values({ userId: u.id, action: "signup" }).exec()
   *   return u
   * })
   * ```
   *
   * The callback gets a scoped `Sumak` instance whose builders execute
   * inside the transaction. Commits on resolve, rolls back on throw.
   * If the underlying `Driver` implements `transaction()`, sumak uses
   * it (driver owns connection scoping); otherwise BEGIN/COMMIT/
   * ROLLBACK are emitted via the TCL printer and sent through
   * `driver.execute`.
   *
   * Nested `db.transaction()` calls use SQL savepoints via the outer
   * tx's driver — if you need cross-connection nesting semantics,
   * implement `Driver.transaction` with your own scoping rules.
   */
  /**
   * Bind a query compiled elsewhere to this instance.
   *
   * A compiled query captures the instance it was built from, which is what
   * lets it run itself. Inside a transaction that is the wrong instance: the
   * transaction holds its own connection, and a query compiled outside would
   * send its statement down the pool instead — committing while the
   * transaction around it rolls back.
   *
   * ```ts
   * const addUser = db.insertInto("users").values({ … }).toCompiled<Args>()
   *
   * await db.transaction(async (tx) => {
   *   await tx.prepared(addUser).run({ … }) // inside the transaction
   * })
   * ```
   *
   * The SQL is compiled again for this instance — once, not per call — and the
   * original is untouched.
   */
  prepared<P extends Record<string, unknown>, R>(
    query: CompiledQueryFn<P, R>,
  ): CompiledQueryFn<P, R> {
    const printer = this._dialect.createPrinter()
    return compileQuery<P, R>(
      query.node,
      printer,
      (node) => this.compile(node),
      runnersFor<P, R>(this, query.node),
    )
  }

  async transaction<T>(
    fn: (tx: Sumak<DB, D>) => Promise<T>,
    opts: TransactionOptions = {},
  ): Promise<T> {
    const driver = this.driver()
    const combinedOnQuery = this.onQuery()
    return runInTransaction(
      driver,
      this._dialect.name,
      async (scoped) => {
        const scopedDb = new Sumak<DB, D>(this._dialect, this._pluginsArray(), this._tables, {
          normalize: this._normalizeOpts === false ? false : this._normalizeOpts,
          optimizeQueries: this._optimizeOpts === false ? false : this._optimizeOpts,
          rules: this._customRules,
          driver: scoped,
          onQuery: this._onQuery,
          _skipPluginSetup: true,
        })
        // Inherit registered hooks on the scoped instance so the tx
        // block sees the same `result:transform` / `query:before` wiring
        // the parent does. Plugin-registered `onQuery` listeners ride
        // along on the same shared array — the parent already
        // populated it from `setup()`, and the scoped child must see
        // the same observations the parent does.
        scopedDb._hooks = this._hooks
        scopedDb._pluginOnQuery = this._pluginOnQuery
        return fn(scopedDb)
      },
      { ...opts, onQuery: combinedOnQuery },
    )
  }

  /** @internal — the plugins list used to rebuild a scoped Sumak for transactions. */
  private _pluginsArray(): SumakPlugin[] {
    return this._pluginsList
  }

  /**
   * Register a hook handler. Returns an unregister function.
   *
   * ```ts
   * const off = db.hook("query:before", (ctx) => { ... });
   * off(); // unregister
   * ```
   */
  hook<K extends HookName>(name: K, handler: SumakHooks[K]): () => void {
    return this._hooks.hook(name, handler)
  }

  selectFrom<T extends keyof DB & string>(
    table: T,
    alias?: string,
  ): TypedSelectBuilder<DB, T, SelectRow<DB, T>> {
    return new TypedSelectBuilder<DB, T, SelectRow<DB, T>>(
      new SelectBuilder().from(table, alias),
      table,
      this._dialect.createPrinter(),
      (node: ASTNode) => this.compile(node),
      this,
    )
  }

  /**
   * **Spike.** SQL:2023 Part 16 (SQL/PGQ) property-graph query entry
   * point. Returns a `GraphTableBuilder` that emits
   * `FROM GRAPH_TABLE(graph MATCH ... COLUMNS (...))` in standard SQL or
   * `FROM cypher('graph', $$...$$)` on Apache AGE (PG extension — not
   * yet wired up; coming in phase 2 of the PGQ work).
   *
   * ```ts
   * const g = db.graphTable("social")
   *   .match`(p:Person)-[:FOLLOWS]->(f:Person) WHERE p.name = ${"Alice"}`
   *   .columns({ follower: "p.name", followee: "f.name" })
   *   .as("g")
   *
   * db.selectFromGraph(g).select("follower", "followee").toSQL()
   * ```
   *
   * @experimental — surface may change as the spike matures.
   */
  graphTable(name: string): GraphTableBuilder {
    return graphTable(name)
  }

  /**
   * SELECT from a `GraphTableBuilder`. Wraps the graph table in the
   * normal SELECT pipeline so you get WHERE / ORDER BY / LIMIT / joins
   * for free on top of the projected columns.
   *
   * @experimental — see `graphTable()`.
   */
  selectFromGraph(
    g: GraphTableBuilder,
  ): TypedSelectBuilder<DB, keyof DB & string, Record<string, unknown>> {
    const node = g.build()
    return new TypedSelectBuilder(
      new SelectBuilder({
        type: "select",
        distinct: false,
        columns: [],
        from: node,
        joins: [],
        groupBy: [],
        orderBy: [],
        ctes: [],
      }),
      (node.alias ?? node.graph) as any,
      this._dialect.createPrinter(),
      (n: ASTNode) => this.compile(n),
      this as unknown as import("../driver/execute.ts").SumakExecutor,
    )
  }

  /**
   * Scope every unqualified table reference in chained builder calls to
   * the given schema. Returns a proxy with the same builder API that
   * prefixes table names with `"<schema>."` when they don't already
   * contain a dot.
   *
   * ```ts
   * db.withSchema("tenant_42")
   *   .selectFrom("users")       // → FROM "tenant_42"."users"
   *   .select("id")
   *   .toSQL()
   *
   * // Fully-qualified names are left alone:
   * db.withSchema("tenant_42").selectFrom("audit.logs")
   * // → FROM "audit"."logs"
   * ```
   *
   * The scope is request-local: the `db` instance itself is unchanged,
   * and any other query started from `db` (not the returned proxy) uses
   * the default schema.
   */
  withSchema(schema: string): ScopedSumak<DB> {
    return new ScopedSumak<DB>(this, schema)
  }

  /**
   * SELECT from a subquery (derived table).
   *
   * ```ts
   * const sub = db.selectFrom("users").select("id", "name")
   * db.selectFromSubquery(sub, "u").selectAll().compile(db.printer())
   * // SELECT * FROM (SELECT "id", "name" FROM "users") AS "u"
   * ```
   */
  selectFromSubquery<Alias extends string>(
    subquery: { build(): SelectNode },
    alias: Alias,
  ): TypedSelectBuilder<DB, keyof DB & string, Record<string, unknown>> {
    const sub: SubqueryNode = {
      type: "subquery",
      query: subquery.build(),
      alias,
    }
    return new TypedSelectBuilder(
      new SelectBuilder().from(sub),
      alias as any,
      this._dialect.createPrinter(),
      (n: ASTNode) => this.compile(n),
      this as unknown as import("../driver/execute.ts").SumakExecutor,
    )
  }

  /**
   * Start a SELECT whose FROM is a `(VALUES (...)) AS t(cols)` derived
   * table. The `valuesClause` helper builds the node and checks row
   * arity; plug the result in here to get a typed builder whose output
   * row keys off the column-alias list.
   *
   * ```ts
   * const seed = valuesClause({
   *   alias: "seed",
   *   columns: ["id", "label"],
   *   rows: [[val(1), val("one")], [val(2), val("two")]],
   * })
   * db.selectFromValues(seed).selectAll().many()
   * // SELECT * FROM (VALUES (1, 'one'), (2, 'two')) AS "seed"("id", "label")
   * ```
   */
  selectFromValues(
    values: import("../ast/nodes.ts").ValuesClauseNode,
  ): TypedSelectBuilder<DB, keyof DB & string, Record<string, unknown>> {
    return new TypedSelectBuilder<DB, keyof DB & string, Record<string, unknown>>(
      new SelectBuilder().from(values),
      values.alias as any,
      this._dialect.createPrinter(),
      (n: ASTNode) => this.compile(n),
      this as unknown as import("../driver/execute.ts").SumakExecutor,
    )
  }

  /**
   * SELECT COUNT(*) FROM table — convenience shorthand.
   */
  selectCount<T extends keyof DB & string>(table: T): TypedSelectBuilder<DB, T, { count: number }> {
    const star: ExpressionNode = { type: "star" }
    const countFn: ExpressionNode = {
      type: "function_call",
      name: "COUNT",
      args: [star],
      alias: "count",
    }
    return new TypedSelectBuilder<DB, T, { count: number }>(
      new SelectBuilder().columns(countFn).from(table),
      table,
      this._dialect.createPrinter(),
      (node: ASTNode) => this.compile(node),
      this as unknown as import("../driver/execute.ts").SumakExecutor,
    )
  }

  insertInto<T extends keyof DB & string>(table: T): TypedInsertBuilder<DB, T> {
    return new TypedInsertBuilder<DB, T>(
      table,
      this._dialect.createPrinter(),
      (node: ASTNode) => this.compile(node),
      undefined,
      this,
    )
  }

  update<T extends keyof DB & string>(table: T): TypedUpdateBuilder<DB, T> {
    return new TypedUpdateBuilder<DB, T>(
      table,
      this._dialect.createPrinter(),
      (node: ASTNode) => this.compile(node),
      undefined,
      this,
    )
  }

  deleteFrom<T extends keyof DB & string>(table: T): TypedDeleteBuilder<DB, T> {
    return new TypedDeleteBuilder<DB, T>(
      table,
      this._dialect.createPrinter(),
      (node: ASTNode) => this.compile(node),
      undefined,
      false,
      this,
    )
  }

  /**
   * Explicit soft-delete — `UPDATE table SET <col> = CURRENT_TIMESTAMP WHERE ... AND <col> IS NULL`.
   * The trailing `IS NULL` predicate makes the write race-safe against a
   * concurrent restore. Requires a registered `softDelete` plugin whose
   * `tables` list contains this table.
   *
   * ```ts
   * db.softDelete("users").where(({ id }) => id.eq(1)).toSQL()
   * ```
   */
  softDelete<T extends keyof DB & string>(table: T): SoftDeleteBuilder<DB, T> {
    const cfg = this._resolveSoftDeleteConfig(table)
    return new SoftDeleteBuilder<DB, T>({
      table,
      cfg,
      printer: this._dialect.createPrinter(),
      compile: (n: ASTNode) => this.compile(n),
      executor: this as unknown as import("../driver/execute.ts").SumakExecutor,
    })
  }

  /**
   * Restore a previously soft-deleted row. Race-safe: the generated
   * UPDATE only targets rows that are currently marked deleted.
   *
   * ```ts
   * db.restore("users").where(({ id }) => id.eq(1)).toSQL()
   * ```
   */
  restore<T extends keyof DB & string>(table: T): RestoreBuilder<DB, T> {
    const cfg = this._resolveSoftDeleteConfig(table)
    return new RestoreBuilder<DB, T>({
      table,
      cfg,
      printer: this._dialect.createPrinter(),
      compile: (n: ASTNode) => this.compile(n),
      executor: this as unknown as import("../driver/execute.ts").SumakExecutor,
    })
  }

  private _resolveSoftDeleteConfig(table: string): SoftDeleteConfig {
    const plugin = this._plugins.getByInstance(SoftDeletePlugin)
    if (!plugin) {
      throw new Error(
        `db.softDelete()/restore() requires the softDelete plugin to be registered.\n` +
          `  Add it in sumak({ plugins: [softDelete({ tables: ["${table}"] })] }).`,
      )
    }
    const cfg = plugin.getConfig()
    if (!cfg.tables.has(table)) {
      throw new Error(
        `Table "${table}" is not configured for soft-delete.\n` +
          `  Add it to softDelete({ tables: [...] }) — currently configured: ` +
          `[${[...cfg.tables].map((t) => `"${t}"`).join(", ")}].`,
      )
    }
    return { column: cfg.column, flag: cfg.flag }
  }

  /**
   * MERGE INTO target USING source ON condition.
   *
   * ```ts
   * db.mergeInto("users", {
   *   source: "staging",
   *   alias: "s",                             // optional; defaults to source name
   *   on: ({ target, source }) => target.id.eq(source.id),
   * })
   *   .whenMatchedThenUpdate({ name: "updated" })
   *   .whenNotMatchedThenInsert({ name: "new", email: "e@x.com" })
   *   .toSQL()
   * ```
   *
   */
  mergeInto<T extends keyof DB & string, S extends keyof DB & string>(
    target: T,
    options: {
      source: S
      alias?: string
      on: (proxies: {
        target: { [K in keyof DB[T] & string]: Col<any> }
        source: { [K in keyof DB[S] & string]: Col<any> }
      }) => Expression<boolean>
    },
  ): TypedMergeBuilder<DB, T, S> {
    const source = options.source
    const alias = options.alias ?? (source as unknown as string)
    const onCallback = options.on

    const makeProxy = (prefix: string) =>
      new Proxy(
        {},
        {
          get(_t: any, colName: string) {
            return new Col(colName, prefix)
          },
        },
      )
    const proxies = {
      target: makeProxy(target),
      source: makeProxy(alias),
    } as any
    const onExpr = onCallback(proxies)
    return new TypedMergeBuilder<DB, T, S>(
      target,
      source,
      alias,
      onExpr,
      this._dialect.createPrinter(),
      (node: ASTNode) => this.compile(node),
      undefined,
      this,
    )
  }

  /**
   * Compile an AST node through the full 7-layer pipeline:
   *
   * ```
   * AST → Plugin transform → Hooks → Normalize (NbE) → Optimize (rewrite rules) → Print → Plugin query transform → Hooks
   * ```
   */
  compile(node: ASTNode | DDLNode | TclNode): CompiledQuery {
    // Route TCL nodes directly — no plugins, hooks, normalize, or optimize apply.
    if (typeof node.type === "string" && node.type.startsWith("tcl_")) {
      return new TclPrinter(this._dialect.name).print(node as TclNode)
    }
    // Route DDL nodes directly — DDL itself is not subject to plugins
    // (you cannot "soft-delete" a CREATE TABLE). However, when the DDL
    // carries an embedded SELECT (CREATE TABLE … AS SELECT, CREATE
    // VIEW AS SELECT), the inner SELECT MUST still pass through the
    // full pipeline — plugin transforms, hooks, normalize, optimize —
    // otherwise a `CREATE VIEW tenant_orders AS SELECT * FROM orders`
    // on a multi-tenant table silently captures every tenant's rows
    // into the view. Route `asSelect` recursively through compile().
    if (isDDLNode(node)) {
      return new DDLPrinter(this._dialect.name, (sel) => this.compile(sel)).print(node as DDLNode)
    }

    // 1. Plugin AST transform
    let ast = this._plugins.transformNode(node as ASTNode)

    // 2. Type-specific before hooks
    const table = this._extractTableName(ast)
    switch (ast.type) {
      case "select": {
        const result = this._hooks.callHook("select:before", { node: ast, table })
        if (result) ast = result
        break
      }
      case "insert": {
        const result = this._hooks.callHook("insert:before", { node: ast, table })
        if (result) ast = result
        break
      }
      case "update": {
        const result = this._hooks.callHook("update:before", { node: ast, table })
        if (result) ast = result
        break
      }
      case "delete": {
        const result = this._hooks.callHook("delete:before", { node: ast, table })
        if (result) ast = result
        break
      }
    }

    // 3. Generic before hook
    const beforeResult = this._hooks.callHook("query:before", { node: ast, table })
    if (beforeResult) ast = beforeResult

    // 4-5. Normalize (NbE), then optimize (rewrite rules). optimize() runs the
    // normalizer itself, so it is called once whichever of the two is enabled.
    if (this._optimizeOpts !== false) {
      ast = optimize(ast, {
        ...this._optimizeOpts,
        rules: [...(this._optimizeOpts.rules ?? BUILTIN_RULES), ...this._customRules],
        normalize: this._normalizeOpts,
      })
    } else if (this._normalizeOpts !== false) {
      ast = normalizeQuery(ast, this._normalizeOpts)
    }

    // 6. Print to SQL
    const printer = this._dialect.createPrinter()
    let query = printer.print(ast)

    // 7. After hook
    const afterResult = this._hooks.callHook("query:after", { node: ast, table, query })
    if (afterResult) query = afterResult

    return query
  }

  /**
   * Transform result rows through plugins and hooks. The optional
   * `ctx` argument propagates AST context (source table, column map)
   * down to both plugin `transformResult` calls and the
   * `result:transform` hook.
   */
  transformResult(
    rows: Record<string, unknown>[],
    ctx?: import("../plugin/types.ts").ResultContext,
  ): Record<string, unknown>[] {
    let result = this._plugins.transformResult(rows, ctx)
    const hookResult = this._hooks.callHook("result:transform", result, ctx)
    if (hookResult) result = hookResult
    return result
  }

  /**
   * The printer to hand to `builder.compile(...)`. When the instance has
   * plugins or compile-time hooks, `print()` runs the full {@link compile}
   * pipeline, so `query.compile(db.printer())` is filtered exactly like
   * `query.toSQL()`. Without them it is the dialect's bare printer.
   */
  printer(): Printer {
    const bare = this._dialect.createPrinter()
    return {
      print: (node) =>
        this._pluginsList.length > 0 || this._hooks.hasCompileHooks()
          ? this.compile(node)
          : bare.print(node),
      coerceParam: (value) => bare.coerceParam(value),
    }
  }

  /** Schema builder for DDL operations (CREATE TABLE, ALTER TABLE, etc.) */
  get schema(): SchemaBuilder {
    return new SchemaBuilder(this._dialect.name)
  }

  /**
   * Generate CREATE TABLE SQL for all tables in the schema.
   *
   * Bridges the gap between `sumak({ tables })` definition and DDL.
   * Reads ColumnBuilder metadata (dataType, notNull, primaryKey, references)
   * and produces CREATE TABLE statements.
   *
   * ```ts
   * const db = sumak({ dialect: pgDialect(), tables: { users: { id: serial().primaryKey(), name: text().notNull() } } })
   * const ddl = db.generateDDL()
   * // [{ sql: 'CREATE TABLE "users" ("id" serial PRIMARY KEY NOT NULL, "name" text NOT NULL)', params: [] }]
   * ```
   */
  generateDDL(options?: { ifNotExists?: boolean }): CompiledQuery[] {
    const results: CompiledQuery[] = []

    for (const [tableName, table] of Object.entries(this._schema)) {
      const printer = new DDLPrinter(this._dialect.name, (sel) => this.compile(sel))
      const node = createTableFromSchema(tableName, table)
      results.push(printer.print(options?.ifNotExists ? { ...node, ifNotExists: true } : node))

      for (const idx of table.indexes ?? []) {
        const indexPrinter = new DDLPrinter(this._dialect.name, (sel) => this.compile(sel))
        const indexNode = createIndexFromDef(tableName, idx)
        results.push(
          indexPrinter.print(
            options?.ifNotExists ? { ...indexNode, ifNotExists: true } : indexNode,
          ),
        )
      }
    }
    return results
  }

  /** Compile a DDL node to SQL. */
  compileDDL(node: DDLNode): CompiledQuery {
    // Same as compile(): embedded SELECTs in AS SELECT / asSelect must
    // route through the full pipeline so plugins apply.
    const printer = new DDLPrinter(this._dialect.name, (sel) => this.compile(sel))
    return printer.print(node)
  }

  private _extractTableName(node: ASTNode): string | undefined {
    return _extractTableName(node)
  }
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
])

function isDDLNode(node: { type: string }): boolean {
  return DDL_NODE_TYPES.has(node.type)
}

function _extractTableName(node: ASTNode): string | undefined {
  switch (node.type) {
    case "select":
      return node.from?.type === "table_ref" ? node.from.name : undefined
    case "insert":
      return node.table.name
    case "update":
      return node.table.name
    case "delete":
      return node.table.name
    case "merge":
      return node.target.name
    default:
      return undefined
  }
}

/**
 * Scope-limited view of a Sumak instance — returned by `db.withSchema()`.
 * Prefixes unqualified table names with the configured schema before
 * delegating to the parent instance. Fully-qualified dotted names
 * (`"audit.logs"`) are left alone.
 */
export class ScopedSumak<DB> {
  constructor(
    private readonly _db: Sumak<DB>,
    private readonly _schema: string,
  ) {}

  private _qualify<T extends keyof DB & string>(table: T): string {
    return table.includes(".") ? table : `${this._schema}.${table}`
  }

  selectFrom<T extends keyof DB & string>(
    table: T,
    alias?: string,
  ): TypedSelectBuilder<DB, T, SelectRow<DB, T>> {
    return this._db.selectFrom(this._qualify(table) as T, alias)
  }

  insertInto<T extends keyof DB & string>(table: T): TypedInsertBuilder<DB, T> {
    return this._db.insertInto(this._qualify(table) as T)
  }

  update<T extends keyof DB & string>(table: T): TypedUpdateBuilder<DB, T> {
    return this._db.update(this._qualify(table) as T)
  }

  deleteFrom<T extends keyof DB & string>(table: T): TypedDeleteBuilder<DB, T> {
    return this._db.deleteFrom(this._qualify(table) as T)
  }

  softDelete<T extends keyof DB & string>(table: T): SoftDeleteBuilder<DB, T> {
    return this._db.softDelete(this._qualify(table) as T)
  }

  restore<T extends keyof DB & string>(table: T): RestoreBuilder<DB, T> {
    return this._db.restore(this._qualify(table) as T)
  }

  mergeInto<T extends keyof DB & string, S extends keyof DB & string>(
    target: T,
    options: {
      source: S
      alias?: string
      on: (proxies: {
        target: { [K in keyof DB[T] & string]: Col<any> }
        source: { [K in keyof DB[S] & string]: Col<any> }
      }) => Expression<boolean>
    },
  ): TypedMergeBuilder<DB, T, S> {
    // If the caller didn't pass an alias, derive it from the source's
    // unqualified name — otherwise `Sumak.mergeInto`'s default
    // (`alias ?? source`) would set the alias to the fully-qualified
    // name `"schema.table"`, which the printer then quotes as one
    // identifier (`"schema.table"`) instead of two.
    const sourceName = options.source as unknown as string
    const derivedAlias = options.alias ?? (sourceName.split(".").at(-1) as string)
    return this._db.mergeInto(this._qualify(target) as T, {
      ...options,
      source: this._qualify(options.source) as S,
      alias: derivedAlias,
    })
  }
}

/**
 * Accept either the legacy shape (table → columns map) or the
 * normalized shape (table → `{ columns, constraints? }`). Leaf values
 * are `ColumnBuilder` instances in the legacy shape; in the normalized
 * shape the entry is always an object with a `columns` field.
 */
function normalizeConstructorTables(
  tables:
    | Record<string, Record<string, ColumnBuilder<any, any, any>>>
    | Record<string, NormalizedTable>,
): Record<string, NormalizedTable> {
  if (isNormalizedRecord(tables)) return tables as Record<string, NormalizedTable>
  const out: Record<string, NormalizedTable> = {}
  for (const [name, entry] of Object.entries(tables)) {
    if (
      entry &&
      typeof entry === "object" &&
      "columns" in entry &&
      isColumnsRecord(entry.columns)
    ) {
      const normalized = entry as NormalizedTable
      const lowered: NormalizedTable = { columns: normalized.columns }
      if (normalized.constraints) {
        ;(lowered as { constraints?: unknown }).constraints = normalized.constraints
      }
      if (normalized.indexes) {
        ;(lowered as { indexes?: unknown }).indexes = normalized.indexes
      }
      out[name] = lowered
    } else {
      out[name] = { columns: entry as Record<string, ColumnBuilder<any, any, any>> }
    }
  }
  return out
}

function isColumnsRecord(value: unknown): value is Record<string, ColumnBuilder<any, any, any>> {
  if (value === null || typeof value !== "object") return false
  // Empty objects are valid columns records (zero-column tables aren't
  // useful but we don't want to misclassify them as legacy). For
  // non-empty objects, any value with a `_def` field is a ColumnBuilder.
  for (const v of Object.values(value)) {
    return v !== null && typeof v === "object" && "_def" in v
  }
  return true
}

/**
 * Unused in this file but kept alongside {@link normalizeConstructorTables}
 * so anyone reading the module can see the two sides of the input path.
 */
export type { TableConstraints }
