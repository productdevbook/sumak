import type { Driver } from "../driver/types.ts"
import type { MigrationOptions } from "../migrate/runner.ts"
import type { Sumak } from "../sumak.ts"

/**
 * The default export of `sumak.config.ts`: the app's own `sumak()` instance and what the commands
 * need besides it. The CLI finds the one `sumak.config.ts`, `.mts`, `.js` or `.mjs` of the working
 * directory; `--config <path>` or the environment variable `SUMAK_CONFIG` names another.
 *
 * ```ts
 * // sumak.config.ts
 * import { Pool } from "pg"
 * import { defineSchema, serial, sumak, text } from "sumak"
 * import { defineConfig } from "sumak/cli"
 * import { pgDriver } from "sumak/drivers/pg"
 * import { pgDialect } from "sumak/pg"
 *
 * const schema = defineSchema({
 *   tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
 * })
 * const db = sumak({
 *   dialect: pgDialect({ version: 17 }),
 *   driver: pgDriver(new Pool({ connectionString: process.env.DATABASE_URL })),
 *   schema,
 * })
 *
 * export default defineConfig({ db, migrations: "./db/migrations" })
 * ```
 */
export interface CliConfig extends CliEnvironment {
  /**
   * What `--env <name>` changes. Each key an environment has replaces the one of the config whole,
   * and only its `db` is called.
   *
   * ```ts
   * import { Pool } from "pg"
   * import { sumak } from "sumak"
   * import { defineConfig } from "sumak/cli"
   * import { pgDriver } from "sumak/drivers/pg"
   * import { pgDialect } from "sumak/pg"
   *
   * const connect = (connectionString: string | undefined) =>
   *   sumak({ dialect: pgDialect(), schema, driver: pgDriver(new Pool({ connectionString })) })
   *
   * export default defineConfig({
   *   db: () => connect(process.env.DATABASE_URL),
   *   environments: {
   *     staging: { db: () => connect(process.env.STAGING_DATABASE_URL) },
   *   },
   * })
   * ```
   */
  readonly environments?: Readonly<Record<string, CliEnvironment>>
}

/** The keys of the config that `environments` can replace. */
export interface CliEnvironment {
  /**
   * The app's `sumak()` instance, or a function that returns one. Its dialect, schema and driver
   * are used; its plugins, hooks and `onQuery` never see a statement of the CLI. The driver is
   * closed when the command ends.
   *
   * The migration manages the object kinds the schema declares: a `defineSchema` without `views`
   * never touches the database's views.
   */
  readonly db?: Sumak<any, any> | (() => Sumak<any, any> | Promise<Sumak<any, any>>)
  /**
   * The directory of the migration files, their snapshots and `sumak.sum`, from the working
   * directory. Default: `./migrations`.
   */
  readonly migrations?: string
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
   *   db,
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
     * A direct connection for the migration, used instead of the driver of `db`. The migration lock of the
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
     *   db,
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
    /**
     * Columns and tables that have a new name in the schema, in database names. `migrate generate`,
     * `push` and `plan` read it, together with the flags `--rename` and `--rename-table`. An entry
     * can stay after the rename is applied. See `renames` of `diffSchemas`.
     *
     * ```ts
     * import { sql } from "sumak"
     * import { defineConfig } from "sumak/cli"
     *
     * export default defineConfig({
     *   db,
     *   migrate: {
     *     renames: { columns: { "users.fullname": "name" }, tables: { posts: "articles" } },
     *     typeMigrations: { "users.age": { using: sql`age::int` } },
     *     backfill: { "users.nickname": sql`''` },
     *   },
     * })
     * ```
     */
    readonly renames?: MigrationOptions["renames"]
    /** How a column of another type gets its values. See `typeMigrations` of `diffSchemas`. */
    readonly typeMigrations?: MigrationOptions["typeMigrations"]
    /** The value the rows get in a new NOT NULL column. See `backfill` of `diffSchemas`. */
    readonly backfill?: MigrationOptions["backfill"]
  }
  /** What `introspect` reads and how it writes it, as in `introspect()` and `generateSchemaCode()`. */
  readonly introspect?: {
    /** The file `introspect` writes, from the working directory; stdout when omitted. The flag is `--out`. */
    readonly outFile?: string
    /** How column keys are written. The flag is `--casing`. Default: `"auto"`. */
    readonly casing?: "auto" | "snake_case" | "none"
    /** PostgreSQL: also read these roles and their grants. The flag is `--roles`. */
    readonly roles?: readonly string[]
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

/** Gives the config its type, for the editor and for `tsc`. */
export function defineConfig(config: CliConfig): CliConfig {
  return config
}
