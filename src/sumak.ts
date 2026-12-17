import type { DDLNode } from "./ast/ddl-nodes.ts"
import type { ASTNode, ExpressionNode } from "./ast/nodes.ts"
import type { TclNode } from "./ast/tcl-nodes.ts"
import type { CompiledQueryFn } from "./builder/compiled.ts"
import { compileQuery } from "./builder/compiled.ts"
import { SchemaBuilder } from "./builder/ddl/schema-builder.ts"
import { runnersFor } from "./builder/runners.ts"
import type { Dialect } from "./dialect/types.ts"
import { MissingDriverError, runExecute, runQuery } from "./driver/execute.ts"
import type { SumakExecutor } from "./driver/execute.ts"
import { runInTransaction } from "./driver/transaction.ts"
import type { TransactionOptions } from "./driver/transaction.ts"
import type { Driver, ExecuteResult, OnQueryListener, Row } from "./driver/types.ts"
import { createIndexFromDef, createTableFromSchema } from "./migrate/diff.ts"
import { normalizeQuery } from "./normalize/query.ts"
import type { NormalizeOptions } from "./normalize/types.ts"
import { optimize } from "./optimize/optimizer.ts"
import { BUILTIN_RULES } from "./optimize/rules.ts"
import type { OptimizeOptions, RewriteRule } from "./optimize/types.ts"
import { Hookable } from "./plugin/hooks.ts"
import type { HookName, SumakHooks } from "./plugin/hooks.ts"
import { PluginManager } from "./plugin/plugin-manager.ts"
import { SoftDeletePlugin } from "./plugin/soft-delete.ts"
import type { ResultContext, SumakPlugin } from "./plugin/types.ts"
import { validatePluginTargets } from "./plugin/validate-targets.ts"
import { WithSchemaPlugin } from "./plugin/with-schema.ts"
import { DDLPrinter } from "./printer/ddl.ts"
import { TclPrinter } from "./printer/tcl.ts"
import type { QueryContext } from "./query/context.ts"
import type { DeleteBuilder } from "./query/delete.ts"
import type { Needs } from "./query/gate.ts"
import type { InsertBuilder } from "./query/insert.ts"
import type { MergeTarget } from "./query/merge.ts"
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
import { functionKeys } from "./schema/define-schema.ts"
import type { AnySchema } from "./schema/define-schema.ts"
import type { ReadableDb, TableNames, WritableDb } from "./schema/schema-types.ts"
import type { SelectRow } from "./schema/types.ts"
import type { CompiledQuery, SQLDialect } from "./types.ts"

export interface SumakConfig<S extends AnySchema, D extends SQLDialect = SQLDialect> {
  dialect: Dialect<D>
  /** The `defineSchema()` value: the one description of the database. */
  schema: S
  plugins?: SumakPlugin[]
  /** Lifecycle hooks registered at construction; `db.hook()` adds more later. */
  hooks?: { [K in HookName]?: SumakHooks[K] }
  /**
   * Optional database driver: enables `.many()` / `.one()` / `.first()` / `.exec()` on builders
   * and `db.transaction()`. Without it sumak still builds SQL; you execute it yourself.
   */
  driver?: Driver
  /**
   * Called synchronously around every driver call with `{ phase: "start" | "end" | "error", sql,
   * params, durationMs?, rowCount?, error? }`. Errors it throws are swallowed.
   */
  onQuery?: OnQueryListener
  /** AST normalization (NbE). Default: true */
  normalize?: boolean | NormalizeOptions
  /** AST optimization (rewrite rules). Default: true */
  optimizeQueries?: boolean | OptimizeOptions
  /** Custom rewrite rules, run after the built-in ones. */
  rules?: RewriteRule[]
}

interface Core {
  readonly dialect: Dialect<SQLDialect>
  readonly schema: AnySchema
  readonly plugins: readonly SumakPlugin[]
  readonly manager: PluginManager
  readonly hooks: Hookable
  readonly normalize: NormalizeOptions | false
  readonly optimize: OptimizeOptions | false
  readonly rules: readonly RewriteRule[]
  readonly onQuery: OnQueryListener | undefined
  readonly pluginOnQuery: OnQueryListener[]
  combinedOnQuery?: OnQueryListener
}

/**
 * The typed database: `S` is the `defineSchema()` value, `D` the dialect. Reads see the tables
 * and views of the schema, writes only its tables.
 *
 * ```ts
 * const db = sumak({ dialect: pgDialect(), schema })
 * db.selectFrom("users").select("id").where(({ users }) => users.id.eq(1)).toSQL()
 * ```
 */
export function sumak<S extends AnySchema, D extends SQLDialect = SQLDialect>(
  config: SumakConfig<S, D>,
): Sumak<S, D> {
  const plugins = [...(config.plugins ?? [])]
  validatePluginTargets(config.schema, plugins)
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
    optimize:
      config.optimizeQueries === false
        ? false
        : typeof config.optimizeQueries === "object"
          ? config.optimizeQueries
          : {},
    rules: config.rules ?? [],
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
  extends SchemaRoot<ReadableDb<S>, S["__fns"]>
  implements SumakExecutor
{
  readonly #core: Core
  readonly #driver: Driver | undefined
  readonly #write: WriteRoot<WritableDb<S>, D>
  readonly #ctx: QueryContext

  /** The `defineSchema()` value this instance was built from. */
  readonly definition: S
  readonly dialect: Dialect<D>

  /** @internal Use `sumak()`. */
  constructor(core: Core, driver?: Driver) {
    const ctx: { -readonly [K in keyof QueryContext]: QueryContext[K] } = {
      dialect: core.dialect,
      compile: (node) => compileWith(core, node),
      schema: core.schema,
      softDelete: (table) => resolveSoftDelete(core, table),
    }
    super(ctx, functionKeys(core.schema))
    ctx.executor = this
    this.#core = core
    this.#driver = driver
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
   * throws. The callback gets the same typed object, bound to the transaction's connection.
   */
  async transaction<T>(
    fn: (tx: Sumak<S, D>) => Promise<T>,
    opts: TransactionOptions = {},
  ): Promise<T> {
    return runInTransaction(
      this.driver(),
      this.#core.dialect.name,
      async (scoped) => fn(new Sumak<S, D>(this.#core, scoped)),
      { ...opts, onQuery: this.onQuery() },
    )
  }

  /** A new instance with more plugins; this one is unchanged. */
  use(...plugins: SumakPlugin[]): Sumak<S, D> {
    validatePluginTargets(this.#core.schema, plugins)
    const core = rebuild(this.#core, [...this.#core.plugins, ...plugins], this.#core.hooks.fork())
    runSetup(core, plugins)
    return new Sumak<S, D>(core, this.#driver)
  }

  /** A new instance whose unqualified table names are prefixed with `schema`; `"audit.logs"` is left alone. */
  withSchema(schema: string): Sumak<S, D> {
    const core = rebuild(
      this.#core,
      [...this.#core.plugins, new WithSchemaPlugin(schema)],
      this.#core.hooks,
    )
    return new Sumak<S, D>(core, this.#driver)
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
      (node) => this.compile(node),
      runnersFor<P, R>(this, query.node),
    )
  }

  /** Compile an AST node through plugins, hooks, normalize, optimize and the printer. */
  compile(node: ASTNode | DDLNode | TclNode): CompiledQuery {
    return compileWith(this.#core, node)
  }

  /** Compile a DDL node to SQL. */
  compileDDL(node: DDLNode): CompiledQuery {
    return new DDLPrinter(this.#core.dialect.name, (sel) => this.compile(sel)).print(node)
  }

  /** Builders for CREATE / ALTER / DROP statements. */
  get schema(): SchemaBuilder {
    return new SchemaBuilder(this.#core.dialect.name)
  }

  /** CREATE TABLE and CREATE INDEX statements for every table of the schema. */
  generateDDL(options?: { ifNotExists?: boolean }): CompiledQuery[] {
    const results: CompiledQuery[] = []
    const printer = new DDLPrinter(this.#core.dialect.name, (sel) => this.compile(sel))
    for (const [tableName, table] of Object.entries(this.#core.schema.normalized)) {
      const node = createTableFromSchema(tableName, table)
      results.push(printer.print(options?.ifNotExists ? { ...node, ifNotExists: true } : node))
      for (const idx of table.indexes ?? []) {
        const indexNode = createIndexFromDef(tableName, idx)
        results.push(
          printer.print(options?.ifNotExists ? { ...indexNode, ifNotExists: true } : indexNode),
        )
      }
    }
    return results
  }

  driver(): Driver {
    if (!this.#driver) throw new MissingDriverError()
    return this.#driver
  }

  driverOrNull(): Driver | undefined {
    return this.#driver
  }

  dialectName(): D {
    return this.#core.dialect.name as D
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

  /** Rows through the plugins' and hooks' `transformResult`. */
  transformResult(rows: Row[], ctx?: ResultContext): Row[] {
    let result = this.#core.manager.transformResult(rows, ctx)
    const hooked = this.#core.hooks.callHook("result:transform", result, ctx)
    if (hooked) result = hooked
    return result
  }

  /** Run a compiled query through the driver and the result pipeline. */
  async executeCompiled(query: CompiledQuery): Promise<Row[]> {
    return runQuery(this.driver(), query, (r) => this.transformResult(r), undefined, this.onQuery())
  }

  /** Run a compiled statement that returns no rows. */
  async executeCompiledNoRows(query: CompiledQuery): Promise<ExecuteResult> {
    return runExecute(this.driver(), query, undefined, this.onQuery())
  }
}

function resolveSoftDelete(core: Core, table: string) {
  const plugin = core.manager.getByInstance(SoftDeletePlugin)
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
        `  Add it to softDelete({ tables: [...] }); currently configured: ` +
        `[${[...cfg.tables].map((t) => `"${t}"`).join(", ")}].`,
    )
  }
  return { column: cfg.column, flag: cfg.flag }
}

function compileWith(core: Core, node: ASTNode | DDLNode | TclNode): CompiledQuery {
  if (typeof node.type === "string" && node.type.startsWith("tcl_")) {
    return new TclPrinter(core.dialect.name).print(node as TclNode)
  }
  // DDL is not subject to plugins, but the SELECT inside CREATE VIEW / CREATE TABLE AS must be:
  // otherwise a view over a multi-tenant table captures every tenant's rows.
  if (DDL_NODE_TYPES.has(node.type)) {
    return new DDLPrinter(core.dialect.name, (sel) => compileWith(core, sel)).print(node as DDLNode)
  }

  let ast = core.manager.transformNode(node as ASTNode)
  const table = extractTableName(ast)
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

  if (core.optimize !== false) {
    ast = optimize(ast, {
      ...core.optimize,
      rules: [...(core.optimize.rules ?? BUILTIN_RULES), ...core.rules],
      normalize: core.normalize,
    })
  } else if (core.normalize !== false) {
    ast = normalizeQuery(ast, core.normalize)
  }

  let query = core.dialect.createPrinter().print(ast)
  const after = core.hooks.callHook("query:after", { node: ast, table, query })
  if (after) query = after
  return query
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

function extractTableName(node: ASTNode): string | undefined {
  switch (node.type) {
    case "select":
      return node.from?.type === "table_ref" ? node.from.name : undefined
    case "insert":
    case "update":
    case "delete":
      return node.table.name
    case "merge":
      return node.target.name
    default:
      return undefined
  }
}
