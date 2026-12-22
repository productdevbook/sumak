import type { ReindexNode } from "../../ast/ddl-nodes.ts"
import type { SQLDialect } from "../../types.ts"
import { AlterSequenceBuilder } from "./alter-sequence.ts"
import { AlterTableBuilder } from "./alter-table.ts"
import { CopyFromBuilder, CopyToBuilder } from "./copy.ts"
import { CreateIndexBuilder } from "./create-index.ts"
import { CreateSequenceBuilder, DropSequenceBuilder } from "./create-sequence.ts"
import { CreateTableBuilder } from "./create-table.ts"
import { CreateViewBuilder, RefreshMaterializedViewBuilder } from "./create-view.ts"
import {
  AlterTypeAddValueBuilder,
  AlterTypeRenameBuilder,
  AlterTypeRenameValueBuilder,
  CreateDomainBuilder,
  CreateTypeEnumBuilder,
  DropDomainBuilder,
  DropTypeBuilder,
} from "./custom-types.ts"
import {
  DropIndexBuilder,
  DropTableBuilder,
  DropViewBuilder,
  TruncateTableBuilder,
} from "./drop.ts"
import { CreateExtensionBuilder, DropExtensionBuilder } from "./extension.ts"
import { CreateFunctionBuilder, DropFunctionBuilder } from "./function.ts"
import { LockTableBuilder } from "./lock-table.ts"
import { AnalyzeBuilder, ReindexBuilder, VacuumBuilder } from "./maintenance.ts"
import { AlterPolicyBuilder, CreatePolicyBuilder, DropPolicyBuilder } from "./policy.ts"
import { ListenBuilder, NotifyBuilder, UnlistenBuilder } from "./pubsub.ts"
import { CreateSchemaBuilder, DropSchemaBuilder } from "./schema.ts"
import { CreateTriggerBuilder, DropTriggerBuilder } from "./trigger.ts"
import { TruncateBuilder } from "./truncate.ts"
import type { TruncateTableArg } from "./truncate.ts"

/**
 * Schema builder — entry point for DDL operations.
 *
 * ```ts
 * import { ddl } from "sumak/ddl"
 *
 * ddl(db).createTable("users").addColumn("id", "serial", c => c.primaryKey()).build()
 * ddl(db).alterTable("users").addColumn("age", "integer").build()
 * ddl(db).dropTable("users").ifExists().build()
 * ```
 *
 * @experimental
 */
export class SchemaBuilder {
  private _dialect: SQLDialect

  constructor(dialect: SQLDialect) {
    this._dialect = dialect
  }

  createTable(table: string, schema?: string): CreateTableBuilder {
    return new CreateTableBuilder(table, schema)
  }

  alterTable(table: string, schema?: string): AlterTableBuilder {
    return new AlterTableBuilder(table, schema)
  }

  createIndex(name: string): CreateIndexBuilder {
    return new CreateIndexBuilder(name)
  }

  createView(name: string, schema?: string): CreateViewBuilder {
    return new CreateViewBuilder(name, schema)
  }

  dropTable(table: string, schema?: string): DropTableBuilder {
    return new DropTableBuilder(table, schema)
  }

  dropIndex(name: string): DropIndexBuilder {
    return new DropIndexBuilder(name)
  }

  dropView(name: string): DropViewBuilder {
    return new DropViewBuilder(name)
  }

  /**
   * PG-only — `REFRESH MATERIALIZED VIEW [CONCURRENTLY] <name>
   * [WITH NO DATA]`. Rebuilds the cached result of a MATERIALIZED VIEW
   * created via `createView(...).materialized()`. Throws on MySQL /
   * SQLite / MSSQL at print time via the `MATERIALIZED_VIEW` feature
   * flag.
   *
   * ```ts
   * import { compileDDL, ddl } from "sumak/ddl"
   *
   * // Rebuild in the background — readers see old data until done.
   * compileDDL(db, ddl(db).refreshMaterializedView("daily_stats").concurrently().build())
   * ```
   */
  refreshMaterializedView(name: string, schema?: string): RefreshMaterializedViewBuilder {
    return new RefreshMaterializedViewBuilder(name, schema)
  }

  truncateTable(table: string, schema?: string): TruncateTableBuilder {
    return new TruncateTableBuilder(table, schema)
  }

  /**
   * Multi-table TRUNCATE entry point — exposes the full PG grammar
   * (`ONLY`, `RESTART IDENTITY` / `CONTINUE IDENTITY`, `CASCADE` /
   * `RESTRICT`, comma-separated table list). On MySQL / MSSQL only the
   * simple form is supported; the printer refuses any PG-specific
   * modifier and any multi-table list. SQLite has no TRUNCATE — the
   * printer refuses with a pointer at `db.deleteFrom(t).allRows()` as
   * the workaround.
   *
   * Pass a single table name (string) for the common case, or an array
   * to truncate several tables atomically (PG only).
   *
   * ```ts
   * import { compileDDL, ddl } from "sumak/ddl"
   *
   * compileDDL(db, ddl(db).truncate("users").build())
   *   // PG / MySQL / MSSQL: TRUNCATE TABLE "users"
   *
   * compileDDL(db, ddl(db).truncate(["users", "orders"]).cascade().build())
   *   // PG only: TRUNCATE TABLE "users", "orders" CASCADE
   * ```
   */
  truncate(tables: TruncateTableArg | TruncateTableArg[]): TruncateBuilder {
    return new TruncateBuilder(tables)
  }

  createSchema(name: string): CreateSchemaBuilder {
    return new CreateSchemaBuilder(name)
  }

  dropSchema(name: string): DropSchemaBuilder {
    return new DropSchemaBuilder(name)
  }

  /**
   * `CREATE SEQUENCE [IF NOT EXISTS] <name> [AS …] [INCREMENT …] …`.
   * PG and MSSQL only — MySQL and SQLite have no sequence object and
   * the DDL printer refuses on those dialects.
   *
   * ```ts
   * import { compileDDL, ddl } from "sumak/ddl"
   *
   * compileDDL(db,
   *   ddl(db).createSequence("order_no").start(1000).increment(1).build()
   * )
   * // PG/MSSQL: CREATE SEQUENCE "order_no" INCREMENT BY 1 START WITH 1000
   * ```
   */
  createSequence(name: string, schema?: string): CreateSequenceBuilder {
    return new CreateSequenceBuilder(name, schema)
  }

  /**
   * `DROP SEQUENCE [IF EXISTS] <name> [CASCADE]`. PG, MSSQL and MariaDB;
   * MySQL/SQLite refuse via the `SEQUENCES` feature gate. `CASCADE` is
   * PG-only (MSSQL sequences aren't auto-dropped with dependents).
   */
  dropSequence(name: string, schema?: string): DropSequenceBuilder {
    return new DropSequenceBuilder(name, schema)
  }

  /**
   * `ALTER SEQUENCE [IF EXISTS] <name> [AS …] [INCREMENT …] [RESTART …] …`.
   * PG, MSSQL and MariaDB — the same dialect support and feature gate as
   * `CREATE SEQUENCE`.
   *
   * Most common workflows:
   *
   * ```ts
   * import { compileDDL, ddl } from "sumak/ddl"
   *
   * // Reset a counter back to 1 without dropping & recreating.
   * compileDDL(db, ddl(db).alterSequence("order_no").restartWith(1).build())
   * // PG/MSSQL: ALTER SEQUENCE "order_no" RESTART WITH 1
   *
   * // Retune the cache and the step.
   * compileDDL(db,
   *   ddl(db).alterSequence("order_no").cache(100).increment(2).build()
   * )
   * // PG/MSSQL: ALTER SEQUENCE "order_no" INCREMENT BY 2 CACHE 100
   * ```
   *
   * The printer refuses MSSQL-incompatible clauses (`AS`, `START WITH`,
   * `OWNED BY`, `IF EXISTS`) up front so a portable migration that
   * needs to run on both dialects fails at compile time rather than at
   * the database.
   */
  alterSequence(name: string, schema?: string): AlterSequenceBuilder {
    return new AlterSequenceBuilder(name, schema)
  }

  /**
   * PostgreSQL `VACUUM [ ( option, ... ) ] [ table, ... ]` — reclaim
   * row storage left over by dead tuples. PG only. Without any
   * `.table()` / `.tables()` call the emitted SQL is database-wide
   * (the bare `VACUUM` form).
   *
   * ```ts
   * import { compileDDL, ddl } from "sumak/ddl"
   *
   * compileDDL(db, ddl(db).vacuum().table("users").analyze().build())
   * // PG: VACUUM (ANALYZE) "users"
   * ```
   *
   * Refused on MySQL / SQLite / MSSQL at print time — those engines
   * either have a different surface (MySQL `OPTIMIZE TABLE`, SQLite
   * whole-DB option-less VACUUM, MSSQL `DBCC SHRINKDATABASE`) or no
   * equivalent at all.
   */
  vacuum(): VacuumBuilder {
    return new VacuumBuilder()
  }

  /**
   * PostgreSQL `ANALYZE [ ( option, ... ) ] [ table, ... ]` — refresh
   * the planner's row statistics. PG only.
   *
   * ```ts
   * import { compileDDL, ddl } from "sumak/ddl"
   *
   * compileDDL(db, ddl(db).analyze().table("users").build())
   * // PG: ANALYZE "users"
   * ```
   */
  analyze(): AnalyzeBuilder {
    return new AnalyzeBuilder()
  }

  /**
   * PostgreSQL `REINDEX { INDEX | TABLE | SCHEMA | DATABASE | SYSTEM }
   * [CONCURRENTLY] <name>` — rebuild the named indexes. PG only.
   *
   * ```ts
   * import { compileDDL, ddl } from "sumak/ddl"
   *
   * compileDDL(db, ddl(db).reindex("TABLE", "users").concurrently().build())
   * // PG: REINDEX TABLE CONCURRENTLY "users"
   * ```
   *
   * MSSQL has `ALTER INDEX … REBUILD`, MySQL has `OPTIMIZE TABLE` /
   * `ALTER TABLE … FORCE`, SQLite uses its own `REINDEX [name]`
   * shape — each refused at print time, dialect-aware variants are
   * follow-up work.
   */
  reindex(target: ReindexNode["target"], name: string): ReindexBuilder {
    return new ReindexBuilder(target, name)
  }

  /**
   * PostgreSQL Row Level Security — `CREATE POLICY <name> ON <table>
   * [AS PERMISSIVE | RESTRICTIVE] [FOR …] [TO …] [USING (…)] [WITH
   * CHECK (…)]`. PG only — the DDL printer refuses on every non-PG
   * dialect via the `ROW_LEVEL_SECURITY` feature gate.
   *
   * Pair with `ddl(db).alterTable(...).enableRowLevelSecurity()` to
   * turn the per-row machinery on before any policy can take effect.
   *
   * ```ts
   * import { compileDDL, ddl } from "sumak/ddl"
   * import { sql } from "sumak"
   *
   * compileDDL(db,
   *   ddl(db).alterTable("orders").enableRowLevelSecurity().build(),
   * )
   * compileDDL(db,
   *   ddl(db)
   *     .createPolicy("tenant_isolation")
   *     .on("orders")
   *     .for("ALL")
   *     .using(sql`tenant_id = current_setting('app.tenant_id')::int`)
   *     .withCheck(sql`tenant_id = current_setting('app.tenant_id')::int`)
   *     .build(),
   * )
   * ```
   */
  createPolicy(name: string): CreatePolicyBuilder {
    return new CreatePolicyBuilder(name)
  }

  /**
   * `DROP POLICY [IF EXISTS] <name> ON <table> [CASCADE]`. PG only;
   * pairs with {@link createPolicy}.
   */
  dropPolicy(name: string): DropPolicyBuilder {
    return new DropPolicyBuilder(name)
  }

  /**
   * `ALTER POLICY <name> ON <table>` — modify an existing RLS policy
   * in-place. Two distinct forms share the builder:
   *
   *  - Rename — `.on(table).renameTo(newName)`.
   *  - Modify — any combination of `.to(...roles)`, `.using(expr)`,
   *    `.withCheck(expr)`. At least one must be set or PG rejects the
   *    statement.
   *
   * The two forms are mutually exclusive — chaining `.renameTo()`
   * after any modify-form chain (or vice versa) is a builder-side
   * mistake the printer refuses at compile time.
   *
   * The policy *kind* (permissive vs restrictive) and the *command*
   * (`FOR ALL` / `SELECT` / …) are immutable in PG — to change those
   * you have to DROP + CREATE the policy.
   *
   * ```ts
   * import { compileDDL, ddl } from "sumak/ddl"
   * import { sql } from "sumak"
   *
   * compileDDL(db,
   *   ddl(db)
   *     .alterPolicy("tenant_isolation")
   *     .on("orders")
   *     .using(sql`tenant_id = current_setting('app.tenant_id')::int`)
   *     .build(),
   * )
   * ```
   *
   * PG only — the DDL printer refuses on every non-PG dialect via the
   * `ROW_LEVEL_SECURITY` feature gate.
   */
  alterPolicy(name: string): AlterPolicyBuilder {
    return new AlterPolicyBuilder(name)
  }

  /**
   * `CREATE EXTENSION [IF NOT EXISTS] name
   *   [SCHEMA schema] [VERSION 'v'] [CASCADE]`.
   *
   * ```ts
   * import { ddl } from "sumak/ddl"
   *
   * ddl(db).createExtension("btree_gist").ifNotExists().build()
   * // CREATE EXTENSION IF NOT EXISTS "btree_gist"
   * ```
   *
   * PostgreSQL-only. The printer throws on MySQL / SQLite / MSSQL.
   */
  createExtension(name: string): CreateExtensionBuilder {
    return new CreateExtensionBuilder(name)
  }

  /**
   * `DROP EXTENSION [IF EXISTS] name [, ...] [CASCADE | RESTRICT]`.
   *
   * Accepts either a single name or a `string[]` — PG permits a
   * comma-separated list, so the builder preserves that.
   *
   * ```ts
   * import { ddl } from "sumak/ddl"
   *
   * ddl(db).dropExtension(["uuid-ossp", "pgcrypto"]).ifExists().build()
   * // DROP EXTENSION IF EXISTS "uuid-ossp", "pgcrypto"
   * ```
   *
   * PostgreSQL-only. The printer throws on MySQL / SQLite / MSSQL.
   */
  dropExtension(name: string | string[]): DropExtensionBuilder {
    return new DropExtensionBuilder(name)
  }

  /**
   * `CREATE TYPE <name> AS ENUM (...)`. PostgreSQL-only.
   */
  createTypeEnum(name: string): CreateTypeEnumBuilder {
    return new CreateTypeEnumBuilder(name)
  }

  /**
   * `DROP TYPE [IF EXISTS] name [, ...] [CASCADE | RESTRICT]`. PG-only.
   */
  dropType(name: string | string[]): DropTypeBuilder {
    return new DropTypeBuilder(name)
  }

  /**
   * `CREATE DOMAIN <name> AS <type>` with optional DEFAULT / NOT NULL /
   * CHECK. PostgreSQL-only.
   */
  createDomain(name: string, dataType?: string): CreateDomainBuilder {
    return new CreateDomainBuilder(name, dataType)
  }

  /**
   * `DROP DOMAIN [IF EXISTS] name [, ...] [CASCADE | RESTRICT]`. PG-only.
   */
  dropDomain(name: string | string[]): DropDomainBuilder {
    return new DropDomainBuilder(name)
  }

  /**
   * `ALTER TYPE <name> ADD VALUE [IF NOT EXISTS] '<v>'
   *   [BEFORE | AFTER '<existing>']`. PostgreSQL-only.
   *
   * Extends a previously-created enum with a new label, optionally
   * positioned relative to an existing label. Without `.before(...)` /
   * `.after(...)` PG appends the new label at the end (which is the
   * sort order too).
   *
   * ```ts
   * import { compileDDL, ddl } from "sumak/ddl"
   *
   * compileDDL(db,
   *   ddl(db).alterTypeAddValue("order_status").value("refunded").build(),
   * )
   * // ALTER TYPE "order_status" ADD VALUE 'refunded'
   * ```
   *
   * **Migration caveat**: ADD VALUE is incompatible with normal
   * transactional migration tooling — emit it as a standalone step
   * (no surrounding BEGIN/COMMIT) on PG 11 and earlier, and on PG 12+
   * still don't use the new value in the same transaction. See
   * {@link AlterTypeAddValueBuilder} for the full quirk list.
   */
  alterTypeAddValue(name: string): AlterTypeAddValueBuilder {
    return new AlterTypeAddValueBuilder(name)
  }

  /**
   * `ALTER TYPE <name> RENAME TO <new_name>`. PostgreSQL-only.
   *
   * Renames an existing custom type. Every column, function, and cast
   * that references the type continues to work — PG resolves these by
   * the type's OID, not by name. The rename is a single catalog tuple
   * update and is fully transactional, unlike `ADD VALUE`.
   *
   * ```ts
   * import { compileDDL, ddl } from "sumak/ddl"
   *
   * compileDDL(db, ddl(db).alterTypeRename("order_status", "order_state").build())
   * // ALTER TYPE "order_status" RENAME TO "order_state"
   *
   * // Or stage the target name separately:
   * compileDDL(db, ddl(db).alterTypeRename("order_status").to("order_state").build())
   * ```
   *
   * The new name must not collide with any other type, table, view, or
   * sequence in the same schema (PG keeps these in a single namespace).
   * Both names go through `validateFunctionName`.
   */
  alterTypeRename(name: string, newName?: string): AlterTypeRenameBuilder {
    return new AlterTypeRenameBuilder(name, newName)
  }

  /**
   * `ALTER TYPE <name> RENAME VALUE '<old>' TO '<new>'`. PostgreSQL-only
   * (PG 10+).
   *
   * Renames a single label on an existing enum. Stored rows keep their
   * representation across the rename — enum values are stored by OID
   * internally, not as text — so this is a pure catalog operation with
   * no table rewrite, and is fully transactional.
   *
   * ```ts
   * import { compileDDL, ddl } from "sumak/ddl"
   *
   * compileDDL(db,
   *   ddl(db).alterTypeRenameValue("order_status").from("paid").to("captured").build(),
   * )
   * // ALTER TYPE "order_status" RENAME VALUE 'paid' TO 'captured'
   * ```
   *
   * No `IF NOT EXISTS` clause exists for this form — PG raises if the
   * old label is missing or if the new label already exists. Both
   * label strings are escaped via `escapeStringLiteral`; the type
   * name flows through `validateFunctionName`.
   */
  alterTypeRenameValue(typeName: string): AlterTypeRenameValueBuilder {
    return new AlterTypeRenameValueBuilder(typeName)
  }

  /**
   * PostgreSQL `LOCK [TABLE] [ONLY] name [, …] [IN lock_mode MODE]
   * [NOWAIT]` — explicit table-level lock inside the current transaction.
   *
   * PostgreSQL-only. Throws on MySQL/SQLite/MSSQL via `LOCK_TABLE_STMT`.
   */
  lockTable(tables: string | string[]): LockTableBuilder {
    return new LockTableBuilder(tables)
  }

  /**
   * PostgreSQL `COPY <table> [(cols)] FROM STDIN [WITH (...)]` — bulk
   * import direction. The emitted statement opens the COPY protocol
   * channel; the actual row payload must be streamed by the client
   * driver. PostgreSQL-only — refuses on MySQL/SQLite/MSSQL with a
   * pointer at the dialect-native equivalent (`LOAD DATA INFILE` /
   * `.import` / `BULK INSERT`).
   *
   * ```ts
   * import { compileDDL, ddl } from "sumak/ddl"
   *
   * compileDDL(db, ddl(db).copyFrom("users").csv().header().build())
   *   // COPY "users" FROM STDIN WITH (FORMAT csv, HEADER true)
   * ```
   */
  copyFrom(table: string): CopyFromBuilder {
    return new CopyFromBuilder(table)
  }

  /**
   * PostgreSQL `COPY { <table> [(cols)] | (<query>) } TO STDOUT [WITH
   * (...)]` — bulk export direction. The emitted statement opens the
   * COPY protocol channel; the actual row payload must be consumed by
   * the client driver. Same dialect story as {@link copyFrom}.
   *
   * The query form (via `.query(selectBuilder)`) routes the embedded
   * SELECT through the configured printer pipeline — plugins, hooks,
   * normalize, and optimize all apply just like for
   * `CREATE VIEW AS SELECT`.
   *
   * ```ts
   * import { compileDDL, ddl } from "sumak/ddl"
   *
   * compileDDL(db, ddl(db).copyTo("users").csv().header().build())
   *   // COPY "users" TO STDOUT WITH (FORMAT csv, HEADER true)
   *
   * compileDDL(
   *   db,
   *   ddl(db)
   *     .copyTo("users")
   *     .query(db.selectFrom("users").select("id", "email").where(({ users }) => users.active.eq(true)))
   *     .csv()
   *     .build(),
   * )
   *   // COPY (SELECT "id", "email" FROM "users" WHERE ("active" = $1)) TO STDOUT WITH (FORMAT csv)
   * ```
   */
  copyTo(table: string): CopyToBuilder {
    return new CopyToBuilder(table)
  }

  /**
   * PostgreSQL `LISTEN <channel>` — subscribe the current session to a
   * pubsub channel. Notifications sent on the channel via `NOTIFY`
   * arrive through the driver's async notification callback.
   *
   * ```ts
   * import { compileDDL, ddl } from "sumak/ddl"
   *
   * compileDDL(db, ddl(db).listen("cache_invalidation").build())
   * // PG: LISTEN "cache_invalidation"
   * ```
   *
   * Refused on MySQL / SQLite / MSSQL via the `PUBSUB` feature gate —
   * none have a comparable built-in async-pubsub primitive in core.
   */
  listen(channel: string): ListenBuilder {
    return new ListenBuilder(channel)
  }

  /**
   * PostgreSQL `UNLISTEN <channel | *>` — cancel a previous `LISTEN`.
   * Pass `"*"` to drop every active subscription on the session in one
   * statement (useful from a pool's connection-release hook).
   *
   * ```ts
   * import { compileDDL, ddl } from "sumak/ddl"
   *
   * compileDDL(db, ddl(db).unlisten("cache_invalidation").build())
   * // PG: UNLISTEN "cache_invalidation"
   *
   * compileDDL(db, ddl(db).unlisten("*").build())
   * // PG: UNLISTEN *
   * ```
   */
  unlisten(channel: string): UnlistenBuilder {
    return new UnlistenBuilder(channel)
  }

  /**
   * PostgreSQL `NOTIFY <channel> [, '<payload>']` — send an async
   * notification on a channel. The payload is optional; when set it's
   * escaped via `escapeStringLiteral` at print time so arbitrary UTF-8
   * is safe to splice through.
   *
   * ```ts
   * import { compileDDL, ddl } from "sumak/ddl"
   *
   * compileDDL(db, ddl(db).notify("orders_changed").payload("123").build())
   * // PG: NOTIFY "orders_changed", '123'
   * ```
   *
   * PG only — same `PUBSUB` feature gate as LISTEN / UNLISTEN.
   */
  notify(channel: string): NotifyBuilder {
    return new NotifyBuilder(channel)
  }

  /**
   * `CREATE FUNCTION` with a typed expression body (PostgreSQL, ADR
   * 005 Phase 1). The returned builder threads the args and return
   * types through to the `.body(callback)` and `.build().call(...)`
   * surfaces — schema, function body, and every call site share a
   * single typed source of truth.
   *
   * ```ts
   * import { expr, val } from "sumak"
   * import { arg, compileDDL, ddl } from "sumak/ddl"
   *
   * const taxes = ddl(db)
   *   .createFunction("compute_taxes")
   *   .args({ price: arg("numeric"), tax: arg("numeric", { default: val(0.2) }) })
   *   .returns("numeric")
   *   .languageSql()
   *   .body(({ price, tax }) => expr(price).mul(expr(tax).add(1)))
   *   .build()
   *
   * compileDDL(db, taxes.node) // CREATE FUNCTION "compute_taxes"(...)
   * ```
   *
   * PG only — refused on MySQL / SQLite / MSSQL via the
   * `CREATE_FUNCTION` feature gate. The dialects' grammars diverge
   * enough that they're Phase 2 work (separate printers).
   */
  createFunction(name: string, schema?: string): CreateFunctionBuilder {
    return new CreateFunctionBuilder(name, schema)
  }

  /**
   * `DROP FUNCTION [IF EXISTS] <name>[(argTypes)] [CASCADE]`. PG only.
   * Use `.argTypes(...)` to disambiguate when the function name is
   * overloaded — PG refuses an ambiguous bare-name drop.
   */
  dropFunction(name: string, schema?: string): DropFunctionBuilder {
    return new DropFunctionBuilder(name, schema)
  }

  /**
   * `CREATE TRIGGER` — PostgreSQL only (ADR 005 Phase 1). Full grammar
   * surface: BEFORE / AFTER / INSTEAD OF, multi-event (`AFTER INSERT
   * OR UPDATE OR DELETE`), `UPDATE OF (cols)`, FOR EACH ROW /
   * STATEMENT, optional `WHEN` predicate, `EXECUTE FUNCTION fn(args)`,
   * and constraint-trigger DEFERRABLE / INITIALLY DEFERRED.
   *
   * ```ts
   * import { ddl } from "sumak/ddl"
   * import { sql } from "sumak"
   *
   * ddl(db).createTrigger("audit_users_updated")
   *   .on("users")
   *   .after("UPDATE", "email", "phone")
   *   .forEachRow()
   *   .when(sql`NEW."email" IS DISTINCT FROM OLD."email"`)
   *   .executeFunction("log_user_change")
   *   .build()
   * ```
   *
   * PG only — refused on MySQL / SQLite / MSSQL via the
   * `CREATE_TRIGGER` feature gate.
   */
  createTrigger(name: string): CreateTriggerBuilder {
    return new CreateTriggerBuilder(name)
  }

  /** `DROP TRIGGER [IF EXISTS] <name> ON <table> [CASCADE]`. PG only. */
  dropTrigger(name: string): DropTriggerBuilder {
    return new DropTriggerBuilder(name)
  }
}
