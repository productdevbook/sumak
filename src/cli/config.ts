import type { Driver } from "../driver/types.ts"
import type { MigrationOptions } from "../migrate/runner.ts"
import type { Schema } from "../schema/define-schema.ts"
import type { Sumak } from "../sumak.ts"

export type SchemaSource = Schema<any> | Sumak<any, any>

/**
 * User-facing config file shape. A project places a `sumak.config.ts`
 * at the repository root (or passes `--config <path>`) exporting
 * `defineConfig({...})`. The CLI loads it with dynamic `import()` and
 * uses it to wire up migrate / introspect.
 *
 * ```ts
 * // sumak.config.ts
 * import { Pool } from "pg"
 * import { defineSchema, serial, text } from "sumak"
 * import { defineConfig } from "sumak/cli"
 * import { pgDriver } from "sumak/drivers/pg"
 *
 * const schema = defineSchema({
 *   tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
 * })
 *
 * export default defineConfig({
 *   dialect: "pg",
 *   driver: () => pgDriver(new Pool({ connectionString: process.env.DATABASE_URL })),
 *   schema: () => schema,
 *   // optional:
 *   migrations: "./db/migrations",
 *   outFile: "./src/schema.generated.ts",
 * })
 * ```
 */
export interface CliConfig {
  readonly dialect: "pg" | "mysql" | "sqlite" | "mssql"
  /**
   * Factory that produces a sumak `Driver`. Called once at CLI
   * invocation. Kept as a factory (not a pre-built driver) so config
   * files stay side-effect free when imported for schema lookup.
   */
  readonly driver: () => Driver | Promise<Driver>
  /**
   * Factory that returns the current schema: a `defineSchema()` value (tables plus enums,
   * views, functions, triggers, rls and policies), or a `sumak()` instance built from one. An
   * instance also says the server version and the MariaDB flavor through its dialect; a bare
   * schema gets the defaults of `dialect`.
   * Declared as a factory so importing the config doesn't pull in heavy schema modules when
   * not needed.
   *
   * The migration manages the object kinds this schema declares: a `defineSchema` without
   * `views` never touches the database's views.
   */
  readonly schema: () => SchemaSource | Promise<SchemaSource>
  /**
   * The directory of the migration files, their snapshots and `sumak.sum`, from the working
   * directory. Default: `./migrations`.
   */
  readonly migrations?: string
  /** Output path for `sumak introspect`; stdout when omitted. */
  readonly outFile?: string
  /**
   * Database / schema namespace override. For PG + MSSQL this is the
   * schema name (defaults to `public` / `dbo`); for MySQL the database
   * name (defaults to whatever `DATABASE()` reports). `migrate` reads and writes
   * only this PostgreSQL schema, and `sumak_migrations` is in it.
   */
  readonly namespace?: string
  /**
   * PostgreSQL schemas to read besides `namespace`. `migrate push` and `plan` default to the
   * `schemas` of the schema definition; `introspect` reads only `namespace` unless this is set.
   */
  readonly namespaces?: readonly string[]
  /**
   * Settings of `migrate`. `exclude`, `schemas` and `recreateViews` are for the subcommands that
   * read the live database; `migrate generate` opens none.
   *
   * ```ts
   * import { Pool } from "pg"
   * import { defineConfig } from "sumak/cli"
   * import { pgDriver } from "sumak/drivers/pg"
   *
   * export default defineConfig({
   *   dialect: "pg",
   *   driver: () => pgDriver(new Pool({ connectionString: process.env.DATABASE_URL })),
   *   schema: () => schema,
   *   migrate: {
   *     driver: () => pgDriver(new Pool({ connectionString: process.env.DIRECT_DATABASE_URL })),
   *     lockTimeoutMs: 60_000,
   *     ddlLockTimeoutMs: 5_000,
   *   },
   * })
   * ```
   */
  readonly migrate?: {
    /**
     * A direct connection for the migration, used instead of `driver`. The migration lock of the
     * CLI and `SET` belong to a session, which a transaction pooler (PgBouncer with
     * `pool_mode = transaction`) does not keep between statements.
     */
    readonly driver?: () => Driver | Promise<Driver>
    /**
     * An empty database for `sumak migrate verify --shadow`, which applies every migration file
     * there and compares the result with the schema. A database that has a table is refused, and
     * sumak drops nothing in it: create it before the command and drop it after.
     *
     * ```ts
     * import { Pool } from "pg"
     * import { defineConfig } from "sumak/cli"
     * import { pgDriver } from "sumak/drivers/pg"
     *
     * export default defineConfig({
     *   dialect: "pg",
     *   driver: () => pgDriver(new Pool({ connectionString: process.env.DATABASE_URL })),
     *   schema: () => schema,
     *   migrate: {
     *     shadow: () => pgDriver(new Pool({ connectionString: process.env.SHADOW_DATABASE_URL })),
     *   },
     * })
     * ```
     */
    readonly shadow?: () => Driver | Promise<Driver>
    /** `"advisory"` (default), `false` or a lock of your own; `--no-lock` wins over it. */
    readonly lock?: MigrationOptions["lock"]
    /** How long to wait for the `"advisory"` lock. Default: 30000. */
    readonly lockTimeoutMs?: number
    /** How long one statement waits for a table lock. No default. */
    readonly ddlLockTimeoutMs?: number
    /**
     * Rebuild a PostgreSQL enum that loses or reorders values, instead of refusing the change;
     * `migrate generate`, `push` and `plan` read it. It needs `--allow-destructive` as well. See `enumRebuild` of
     * `diffSchemas`.
     */
    readonly enumRebuild?: boolean
    /** Live tables and views to leave alone: `["other_svc_*", "!other_svc_shared"]`. */
    readonly exclude?: readonly string[]
    /** PostgreSQL: patterns that select the schemas to read besides `namespace`. */
    readonly schemas?: readonly string[]
    /** Drops and creates again each view that cannot be compared. The flag is `--recreate-views`. */
    readonly recreateViews?: boolean
    /**
     * PostgreSQL: add constraints `NOT VALID` and validate them in a step of their own, so a table
     * is not locked while its rows are checked. `migrate generate`, `push` and `plan` read it;
     * `generate` writes a file for each group of steps that commits alone. See `safe` of
     * `diffSchemas`.
     */
    readonly safe?: boolean
    /**
     * PostgreSQL: create and drop the indexes of existing tables with `CONCURRENTLY`.
     * `migrate generate`, `push` and `plan` read it; `generate` writes these statements to a file
     * with `-- sumak:transaction none`. See `concurrentIndexes` of `diffSchemas`.
     */
    readonly concurrentIndexes?: boolean
  }
  /** What `introspect` reads and how it writes it, as in `introspect()` and `generateSchemaCode()`. */
  readonly introspect?: {
    /** The tables and views to read. Default: all of them. */
    readonly include?: readonly string[]
    /** The tables and views to leave out, applied after `include`. */
    readonly exclude?: readonly string[]
    /** PostgreSQL: patterns that select the schemas to read besides `namespace`. */
    readonly schemas?: readonly string[]
    /** The type of a JSON column: `{ "users.preferences": "UserPreferences from ./types" }`. */
    readonly types?: Readonly<Record<string, string>>
  }
}

/**
 * Identity helper — the only reason it exists is so user code gets
 * editor autocompletion without having to remember the type name.
 */
export function defineConfig(config: CliConfig): CliConfig {
  return config
}
