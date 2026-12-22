import { unsupportedForm } from "../dialect/features.ts"
import { InvalidConfigError } from "../errors.ts"
import { partitionKey } from "../schema/partitions.ts"
import { joinTableKey } from "../schema/table-key.ts"
import { compileGlobs } from "../utils/globs.ts"
import type { GlobList } from "../utils/globs.ts"
import type { MigrationDb } from "./db.ts"
import type { DiffOptions, SchemaLike } from "./diff.ts"
import { normalizeSchema, splitSchema } from "./diff.ts"
import { readLiveMssql } from "./live-mssql.ts"
import { readLiveMysql } from "./live-mysql.ts"
import { readLivePg } from "./live-pg.ts"
import { readLiveSqlite } from "./live-sqlite.ts"
import { assertNamespacesSupported } from "./schema-namespaces.ts"

function assertNoNamespaces(dialect: "mysql" | "sqlite", desired: SchemaLike): void {
  const spec = splitSchema(desired)
  assertNamespacesSupported(dialect, {
    schemas: spec.schemas,
    sequences: spec.sequences,
    tables: Object.keys(normalizeSchema(spec.tables)),
    roles: spec.roles,
    grants: spec.grants,
  })
}

function assertSingleNamespace(desired: SchemaLike): void {
  const spec = splitSchema(desired)
  assertNamespacesSupported("mssql", {
    schemas: [],
    sequences: spec.sequences,
    tables: [],
    roles: spec.roles,
    grants: spec.grants,
  })
  const qualified = Object.keys(normalizeSchema(spec.tables)).some((key) => key.includes("."))
  if (spec.schemas.length > 0 || qualified) {
    throw unsupportedForm(
      "mssql",
      "readLiveSchema over a schema with schemas or schema-qualified tables",
      ["pg"],
    )
  }
}

function assertNotExcluded(desired: SchemaLike, excludedBy: GlobList): void {
  const spec = splitSchema(desired)
  const refuse = (kind: string, name: string): void => {
    const pattern = excludedBy(name)
    if (pattern === undefined) return
    throw new InvalidConfigError(
      `the schema declares the ${kind} "${name}", which the exclude pattern "${pattern}" leaves out; remove one of them`,
      "exclude",
    )
  }
  for (const [name, table] of Object.entries(normalizeSchema(spec.tables))) {
    refuse("table", name)
    for (const own of Object.keys(table.partitions ?? {})) {
      refuse("partition", partitionKey(name, own))
    }
  }
  for (const v of Object.values(spec.views)) refuse("view", joinTableKey(v.schema, v.name))
}

export interface LiveSchemaOptions {
  /**
   * PostgreSQL schema (default `public`), SQL Server schema (default `dbo`) or MySQL database
   * (default: the connection's current database) to read. Ignored on SQLite.
   */
  readonly namespace?: string
  /**
   * PostgreSQL namespaces to read besides `namespace`. Default: the `schemas` of the desired
   * schema. A table of another namespace is keyed `"namespace.name"`, as in `defineSchema`; an
   * object in a namespace that is not read is not touched.
   */
  readonly namespaces?: readonly string[]
  /**
   * PostgreSQL: patterns that select the namespaces to read besides `namespace`, in place of the
   * `schemas` of the desired schema. A declared namespace no pattern selects throws
   * {@link InvalidConfigError}.
   */
  readonly schemas?: readonly string[]
  /**
   * The live tables and views to leave alone, as patterns on their `defineSchema` keys (`name`,
   * or `namespace.name` outside the default namespace). `*` is any run of characters, a leading
   * `!` takes back an earlier match, and the last match wins. An excluded table is not compared
   * and never dropped, with its indexes, triggers, policies and grants; one the schema declares
   * throws {@link InvalidConfigError}.
   *
   * ```ts
   * import { readLiveSchema } from "sumak/migrate"
   * import type { MigrationDb } from "sumak/migrate"
   * import { defineSchema, serial } from "sumak"
   *
   * declare const db: MigrationDb
   * const schema = defineSchema({ tables: { users: { id: serial().primaryKey() } } })
   * await readLiveSchema(db, schema, { exclude: ["other_svc_*", "!other_svc_shared"] })
   * ```
   */
  readonly exclude?: readonly string[]
  /**
   * Plans a DROP and a CREATE for each view that cannot be compared: an existing view on MySQL and
   * MariaDB, an existing materialized view on PostgreSQL, the latter with its indexes. Without it
   * each of them gets a warning and is left as it is.
   */
  readonly recreateViews?: boolean
  /**
   * The renames the plan is made with. What they rename is compared under its new name, with its
   * keys and indexes, and is no removal; `before` has the names of the database. Pass the same ones
   * to `planMigration`. An entry that does not fit the database is left for the plan to refuse.
   *
   * No table of yours is renamed or locked for it: the names are changed in what was read. An
   * expression that reads a renamed column in another way than the schema does counts as different.
   *
   * ```ts
   * import { planMigration, readLiveSchema } from "sumak/migrate"
   * import type { MigrationDb } from "sumak/migrate"
   * import { defineSchema, serial, text } from "sumak"
   *
   * declare const db: MigrationDb
   * const schema = defineSchema({ tables: { users: { id: serial().primaryKey(), name: text() } } })
   * const renames = { columns: { "users.fullname": "name" } }
   * const live = await readLiveSchema(db, schema, { renames })
   * const plan = planMigration(db, live.before, schema, { renames })
   * ```
   */
  readonly renames?: DiffOptions["renames"]
}

export interface LiveSchema {
  /**
   * The live database as a diff input. Every piece that matches the desired schema is the
   * desired schema's own definition, so `diffSchemas(before, desired)` emits only what differs.
   */
  readonly before: SchemaLike
  /**
   * Live objects the desired schema does not contain, which the diff would drop. Only kinds
   * the desired schema manages are listed: tables and columns always, enums, views,
   * functions, triggers, row level security and policies when `defineSchema` was given them.
   */
  readonly removals: readonly string[]
  /** Things the desired schema declares that cannot be compared with the live database. */
  readonly warnings: readonly string[]
}

/**
 * Read the live database into the `before` side of `diffSchemas`.
 *
 * The catalog stores defaults, checks, views and policies in its own spelling, so they are never
 * compared with the schema's AST. On PostgreSQL the desired schema is created in a scratch schema
 * inside a transaction that is always rolled back, both sides are read back through the catalog,
 * and a piece is taken as unchanged when the two reads are equal. Nothing is written to the
 * database. SQL Server does the same with scratch tables in the live schema, and compares a view's
 * stored text with the text the printer produces. A trigger of MySQL, SQLite and SQL Server is
 * compared by its text, spaces and comments apart. MySQL cannot roll back DDL, so the desired tables
 * are created as session TEMPORARY tables on one pinned connection and dropped again; foreign keys
 * are compared from their definitions. An existing view on MySQL and an existing materialized view on
 * PostgreSQL are not compared: each gets a warning, or is rebuilt with `recreateViews`. The `sumak`
 * instance needs a driver; on MySQL one with `transaction()`.
 */
export async function readLiveSchema(
  db: MigrationDb,
  desired: SchemaLike,
  options: LiveSchemaOptions = {},
): Promise<LiveSchema> {
  const dialect = db.dialectName()
  if (options.schemas !== undefined && dialect !== "pg") {
    throw unsupportedForm(dialect, "selecting several schemas", ["pg"])
  }
  const excludedBy = compileGlobs(options.exclude ?? [], "exclude")
  assertNotExcluded(desired, excludedBy)
  const excluded = (key: string): boolean => excludedBy(key) !== undefined
  const recreateViews = options.recreateViews === true
  const { renames } = options
  switch (dialect) {
    case "pg":
      return readLivePg(db, desired, {
        namespace: options.namespace ?? "public",
        ...(options.namespaces === undefined ? {} : { namespaces: options.namespaces }),
        ...(options.schemas === undefined ? {} : { schemas: options.schemas }),
        excluded,
        recreateViews,
        renames,
      })
    case "sqlite":
      assertNoNamespaces("sqlite", desired)
      return readLiveSqlite(db, desired, excluded, renames)
    case "mysql":
      assertNoNamespaces("mysql", desired)
      return readLiveMysql(db, desired, options.namespace, excluded, recreateViews, renames)
    case "mssql":
      assertSingleNamespace(desired)
      return readLiveMssql(db, desired, options.namespace ?? "dbo", excluded, renames)
    default:
      throw unsupportedForm(db.dialectName(), "readLiveSchema")
  }
}
