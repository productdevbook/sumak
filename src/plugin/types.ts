import type { CreateViewNode } from "../ast/ddl-nodes.ts"
import type { ASTNode } from "../ast/nodes.ts"
import type { OutputSources } from "../driver/result-sources.ts"
import type { OnQueryListener } from "../driver/types.ts"
import type { ColumnDef } from "../schema/column.ts"
import type { HookName, SumakHooks } from "./hooks.ts"

/**
 * Context accompanying a `transformResult` call. Lets plugins that
 * enrich rows (issue #90 / CASL `__typename`, RLS tagging, column-level
 * masking, …) know which query the rows came from — the source AST and
 * an optional column→table map resolved from the query's SELECT list.
 *
 * The map is keyed by the column's output name (alias if present, else
 * column name). Values are the table the column projects from, when
 * that can be determined unambiguously. Columns from expressions
 * (function calls, literals, computed aliases) or ambiguous joins
 * without an explicit `table.col` reference are omitted.
 *
 * All fields are optional — older `transformResult(rows)` signatures
 * keep working without change.
 */
export interface ResultContext {
  /** The compiled root node (SELECT / INSERT … RETURNING / …). */
  node?: ASTNode
  /** The primary target table name, if the AST had one (FROM / INTO / UPDATE / DELETE). */
  table?: string
  /**
   * Column → source-table map derived from the query's output columns.
   * Present for SELECT statements and for DML with RETURNING.
   */
  columnSources?: Readonly<Record<string, string>>
  /** The rows come from a raw statement: no plan, no column map. */
  raw?: boolean
  /** The schema columns each output reads; present when a plugin sets `needsOutputSources`. */
  outputSources?: OutputSources
  /** What `db.withContext()` was given. */
  context?: unknown
}

/**
 * One-time setup API handed to {@link SumakPlugin.setup}. Lets a plugin
 * register lifecycle hooks (`query:after`, `select:before`, …) and
 * additional `onQuery` observers without pinning a reference to the
 * full `Sumak` instance (which would create an import cycle for plugins
 * that live below the core in the build graph).
 *
 * Listeners passed to `addOnQuery` are chained alongside the listener
 * configured via `sumak({ onQuery })`; sumak invokes each listener
 * exactly once per query event. What a listener throws or rejects with goes
 * to `onQueryError` or the console and never reaches the query.
 */
export interface SumakPluginSetupContext {
  /** Register a lifecycle hook. Returns an unregister function. */
  hook<K extends HookName>(name: K, handler: SumakHooks[K]): () => void
  /** Append an extra `onQuery` listener. Fires after the user-provided one. */
  addOnQuery(listener: OnQueryListener): void
  /**
   * Runs `call` for `listener` outside a query event, such as from a `query:after` hook: what it
   * throws or rejects with is reported as an error of that listener.
   */
  observe(listener: OnQueryListener, call: () => unknown): void
}

/** The views the schema defines, which a row-scoping plugin must know to refuse the ones that bypass it. */
export type PluginViews = Readonly<Record<string, CreateViewNode>>

/** What a plugin may ask of the schema when it is bound: the key of a column by the name the database gives it. */
export interface PluginSchema {
  hasTable(table: string): boolean
  keyOf(table: string, databaseName: string): string | undefined
  /** The names the database gives the columns with this key, over every table. */
  databaseNames(column: string): readonly string[]
  /** The columns of a table by key; `undefined` when the schema has no such table. */
  columnsOf(table: string): Readonly<Record<string, ColumnDef>> | undefined
}

/** The tables and columns a plugin's options name, so `sumak()` can reject names the schema does not have. */
export interface PluginTargets {
  readonly tables?: readonly string[]
  readonly views?: readonly string[]
  readonly columns?: readonly { readonly table?: string; readonly column: string }[]
}

/**
 * Plugin interface for sumak.
 *
 * Plugins can intercept at three points:
 * 1. transformNode — modify the AST before compilation (safe: structural guarantees preserved)
 * 2. transformResult — modify result rows after execution
 * 3. setup — register lifecycle hooks or extra `onQuery` observers once
 *    at construction (for plugins that observe rather than rewrite)
 *
 * **Security note:** `transformQuery` was removed because it allowed plugins to modify
 * compiled SQL strings directly, bypassing parameterization and enabling injection.
 * Use `transformNode` to modify queries at the AST level instead.
 */
export interface SumakPlugin {
  readonly name: string

  /**
   * `true` when `transformResult` changes each row on its own, so it may be called with one row.
   * A plugin with `transformResult` and without it makes `stream()` throw. Such a plugin also runs
   * on the rows a `jsonArrayFrom()`, `jsonObjectFrom()` or relation nests in a column, with the
   * context of the nested query.
   */
  readonly perRow?: boolean

  /** `true` when `transformResult` needs `ctx.outputSources`, the columns each output reads. */
  readonly needsOutputSources?: boolean

  /**
   * Whether `transformResult` hides the value of the output or column with this key. `.page()` refuses
   * such a column as a key, because a cursor holds the value the database has.
   */
  masks?(column: string): boolean

  /** Names this plugin's options refer to; a name missing from the schema makes `sumak()` throw. */
  readonly targets?: PluginTargets

  /**
   * The tables whose rows this plugin filters, by schema key, under the name its errors carry. A SQL
   * file that uses one of them is refused, because a file is not rewritten.
   */
  readonly rowScope?: { readonly plugin: string; readonly tables: readonly string[] }

  /**
   * Called when the plugin joins a `Sumak`, before its targets are checked: a column name the
   * plugin defaults to is a database name, and this returns the plugin with the key behind it.
   */
  bind?(schema: PluginSchema): SumakPlugin

  /**
   * Called with the schema's table and view keys (`"billing.invoices"` for a table defined under
   * a schema) when the plugin joins a `Sumak`; returns the plugin to use. A reference reads as
   * `schema.name` when that is a key, else as its bare name.
   */
  forTables?(tables: ReadonlySet<string>): SumakPlugin

  /** Called with the schema's views when the plugin joins a `Sumak`; returns the plugin to use. */
  forViews?(views: PluginViews): SumakPlugin

  /**
   * Called when the schema has FTS5 tables with `content`, by key: such a table returns the text of
   * the table it indexes, so a plugin that filters the rows of one filters those of the other.
   * Returns the plugin to use.
   */
  forSearchTables?(
    tables: Readonly<Record<string, { readonly content: string; readonly contentRowid: string }>>,
  ): SumakPlugin

  /**
   * Transform AST before compilation. Return a new node (never mutate). `context` is what
   * `db.withContext()` was given; a compiled query calls this once, when it is compiled.
   */
  transformNode?(node: ASTNode, context?: unknown): ASTNode

  /**
   * Transform the whole statement once, after every plugin's `transformNode` has run on it and on
   * the statements nested in it. For a rewrite that needs to see the enclosing statements.
   */
  transformTree?(node: ASTNode, context?: unknown): ASTNode

  /**
   * Transform result rows after execution. The second parameter carries
   * AST context (source table, per-column table map). It's optional on
   * the caller side, so plugins using the old `(rows) => rows` shape
   * still work.
   */
  transformResult?(rows: Record<string, unknown>[], ctx?: ResultContext): Record<string, unknown>[]

  /**
   * Called once per `Sumak` instance, right after the plugin pipeline
   * is wired up. Used by observer-style plugins (debug logger, custom
   * metrics) that need to attach hooks or extra `onQuery` listeners
   * without exposing a separate registration API.
   *
   * Plugins that only need `transformNode` / `transformResult` can
   * leave this unimplemented.
   */
  setup?(api: SumakPluginSetupContext): void
}
