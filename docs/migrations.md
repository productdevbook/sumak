# Migrations

<!-- docs:use getting-started#instances -->

The examples use the schema and `db` of [Getting started](./getting-started.md#quick-start).

sumak ships a structural schema-diff engine: give it two schemas and it returns the DDL steps to go from one to the other. The migration functions are in `sumak/migrate`. The [`sumak` command](./cli.md#cli) works on top of them: it writes the steps to [migration files](./migration-files.md#migration-files) and applies those, or changes a database directly.

<!-- docs:prelude migration -->

```ts
import { integer, defineSchema, serial, text } from "sumak"
import { diffSchemas } from "sumak/migrate"

const before = defineSchema({
  tables: { accounts: { id: serial().primaryKey(), name: text().notNull() } },
})
const after = defineSchema({
  tables: {
    accounts: { id: serial().primaryKey(), name: text().notNull(), email: text() },
    notes: { id: serial().primaryKey(), accountId: integer().notNull(), body: text() },
  },
})

// Pure, no driver needed. Returns DDLNode[].
const nodes = diffSchemas(before, after)
```

## Plan and apply

```ts
import { applyMigration, planMigration } from "sumak/migrate"

// The plan: compiled SQL per step, nothing touches the database.
const plan = planMigration(db, before, after)
console.log(plan.steps.map((step) => step.sql))
console.log("destructive:", plan.hasDestructiveSteps)
```

`applyMigration(db, before, after)` plans and runs the steps and returns `{ applied, statements }`. It needs a driver and throws `MigrationRequiresDriverError` without one.

- **Transaction.** The `transaction` option defaults to what the dialect supports. PostgreSQL, SQLite and SQL Server run the steps in one transaction and roll back on any failure; on PostgreSQL a new enum value is committed first, on its own. MySQL commits each DDL statement itself, so it is never wrapped in BEGIN, and `transaction: true` there throws before anything runs.
- **Lock.** Two migrations of one database never run at the same time. A run waits 30 seconds for the lock (`lockTimeoutMs`), then throws `MigrationLockTimeoutError`, and nothing was applied. See [Locks](#locks).
- **Steps.** `plan.modes[i]` says how a step is committed: `"shared"` with its neighbours, `"own"` in a transaction of its own (a new PostgreSQL enum value, `VALIDATE CONSTRAINT`), or `"none"` (`CONCURRENTLY`, and every step on MySQL).
- **A failed step** throws `MigrationStepError` with `index`, `total`, `sql`, `applied` (the statements that stay applied) and `transactional`; the driver error is its `cause`.

```ts norun
import { applyMigration } from "sumak/migrate"

const { applied, statements } = await applyMigration(live, before, after)
```

`diffSchemas`, `planMigration` and `applyMigration` take a `defineSchema()` value or a plain tables record on either side. `runPlan(db, plan)` runs a plan you made earlier.

## Locks

`lock: "advisory"` (the default) is a database lock on the connection that runs the migration. `ddlLockTimeoutMs` limits how long one statement waits for a table lock, so a blocked `ALTER TABLE` does not hold up every query behind it; the statement then fails with `MigrationStepError`. It has no default, and a `CONCURRENTLY` statement runs without it.

```ts norun
import { applyMigration } from "sumak/migrate"

await applyMigration(live, before, after, { lockTimeoutMs: 60_000, ddlLockTimeoutMs: 5_000 })
```

| Database       | Migration lock                                      | `ddlLockTimeoutMs`                             |
| -------------- | --------------------------------------------------- | ---------------------------------------------- |
| PostgreSQL     | `pg_try_advisory_xact_lock`, asked again until free | `lock_timeout`                                 |
| MySQL, MariaDB | `GET_LOCK`, one name for the whole server           | `lock_wait_timeout`, whole seconds, rounded up |
| SQL Server     | `sp_getapplock`                                     | `LOCK_TIMEOUT`                                 |
| SQLite         | the write transaction (`BEGIN IMMEDIATE`)           | `busy_timeout`                                 |

- `lock: false` takes no lock. `lock: { acquire, release }` is a lock of your own: both get the connection the migration runs on, and `release` also runs after a failure. `lockTimeoutMs` with either throws `InvalidConfigError`.
- Outside a transaction the lock needs `Driver.pin()` or `connection: "single"`. On SQLite `transaction: false` needs `lock: false` or a lock of your own.
- Behind a transaction pooler (PgBouncer with `pool_mode = transaction`) `applyMigration` works in its default mode; `transaction: false` does not, because a session lock needs one connection.

## Column defaults

A default that is added or changed on an existing column becomes a `SET DEFAULT` step. A removed default becomes `DROP DEFAULT`. Literal defaults and `defaultTo(sql`…`)` expressions are compared by value, so an unchanged default emits nothing.

## Destructive-change guard

Drops are opt-in: the diff throws `DestructiveMigrationError` unless you ask for them. A changed named constraint (a CHECK or foreign key is dropped and added again) and a narrowed column type are destructive too. `isDestructive(node)` is the one definition the diff, the runner and the CLI share.

```ts
import { diffSchemas } from "sumak/migrate"

diffSchemas(after, before, { allowDestructive: true }) // OK, emits the DROPs
diffSchemas(after, before, { allowDestructive: "ignore" }) // skips DROPs, keeps adds
```

Dropping a constraint that has no `name` in the "before" schema throws, because `DROP CONSTRAINT` needs a name. Give the constraint a `name`, or pass `allowDestructive: "ignore"` to skip that drop.

## Renames and backfill

A renamed column looks like a drop and an add, which loses data. Say so with `renames`. A rename entry that names a column or table the schemas do not contain throws `MigrationRenameError`, so a typo cannot turn into a drop; an entry that is already applied is skipped.

A NOT NULL column without a default cannot be added to a table that has rows. Give it a value with `backfill`: the column is added nullable, every row is set to the expression, and the column is made NOT NULL. On SQLite a constant becomes the column's default; for any other expression the table is rebuilt. Without an entry the diff throws.

```ts
import { defineSchema, serial, sql, text } from "sumak"
import { diffSchemas } from "sumak/migrate"

const renamed = defineSchema({
  tables: {
    accounts: { id: serial().primaryKey(), title: text().notNull(), nickname: text().notNull() },
  },
})

diffSchemas(before, renamed, {
  renames: { columns: { "accounts.name": "title" } },
  backfill: { "accounts.nickname": sql`''` },
})
```

## Rows that forbid a step

Before the first statement, `applyMigration()` and `runPlan()` count the rows a step would fail on: a NULL under a new NOT NULL, and duplicates under a new unique key. If there are any, they throw `MigrationWouldFailError` (`reason`, `table`, `columns`, `count`) and change nothing:

```text
cannot make users.email NOT NULL: 2 rows have a NULL in it. Nothing was changed; fill them first.
cannot add a unique key on users.email: 1 value occurs in more than one row. Nothing was changed; remove the duplicates first.
```

A unique index on an expression is not counted when the same plan changes the columns of its table.

## Steps that block or lose data: `lintPlan()`

`lintPlan()` lists the steps of a plan that make other sessions wait, can fail on the rows that exist, or can lose data. It reads the plan, not the database, and a table the plan creates has no findings.

```ts
import { lintPlan, planMigration } from "sumak/migrate"

const plan = planMigration(db, before, after)
for (const f of lintPlan(plan, { dialect: db.dialect })) {
  console.warn(`${f.code}: ${f.message}. Safer: ${f.safe}`)
}
```

A finding has `code`, `severity`, `step` (the position in `plan.steps`), `table`, `column`, `message` and `safe`.

| `code`                 | What the step does                                                      | Database   |
| ---------------------- | ----------------------------------------------------------------------- | ---------- |
| `set-not-null`         | makes a column NOT NULL and reads every row under a lock                | all        |
| `narrow-type`          | changes a column to a type that holds less                              | all        |
| `table-rewrite`        | writes every row again, or the indexes of a column with a new collation | all        |
| `index-not-concurrent` | builds an index while writes wait                                       | PostgreSQL |
| `fk-not-valid`         | adds a foreign key and checks every row under a lock                    | PostgreSQL |
| `check-not-valid`      | adds a CHECK and checks every row under a lock                          | PostgreSQL |
| `add-unique`           | adds a unique key, which fails on duplicates                            | all        |
| `rename-candidate`     | drops one column and adds another: a rename would keep the values       | all        |
| `drop-index`           | drops an index queries may use; its `severity` is `"info"`              | all        |

## Constraints without a long lock: `safe`

On PostgreSQL `safe: true` adds foreign keys and checks as `NOT VALID` and validates them in a transaction of their own, so writes go on while the rows are read.

```ts
import { defineSchema, integer, varchar } from "sumak"
import { planMigration } from "sumak/migrate"

const was = defineSchema({ tables: { users: { id: integer().primaryKey(), email: varchar(255) } } })
const now = defineSchema({
  tables: { users: { id: integer().primaryKey(), email: varchar(255).notNull() } },
})

planMigration(db, was, now, { safe: true })
```

```sql
ALTER TABLE "users" ADD CONSTRAINT "users_email_not_null" CHECK (("email" IS NOT NULL)) NOT VALID
ALTER TABLE "users" VALIDATE CONSTRAINT "users_email_not_null"
ALTER TABLE "users" ALTER COLUMN "email" SET NOT NULL
ALTER TABLE "users" DROP CONSTRAINT "users_email_not_null"
```

If a run stops in between, the next one finishes it. A foreign key of a partitioned table is added plainly, and other databases ignore the option.

## Concurrent indexes

On PostgreSQL an index with `concurrently: true` is built and dropped while writes go on. `concurrentIndexes: true` in the plan options does it for every index.

```ts
import { defineSchema, defineTable, integer, varchar } from "sumak"
import { planMigration } from "sumak/migrate"

const columns = { id: integer().primaryKey(), email: varchar(255) }
const was = defineSchema({ tables: { users: defineTable("users", columns) } })
const now = defineSchema({
  tables: {
    users: defineTable("users", columns, {
      indexes: [{ name: "users_email_idx", columns: ["email"], concurrently: true }],
    }),
  },
})

planMigration(db, was, now)
```

```sql
CREATE INDEX CONCURRENTLY "users_email_idx" ON "users" ("email")
```

- The step runs outside a transaction, so the steps before it stay applied when it fails.
- The index of a table the plan creates, of a partitioned table and of any other database is built plainly.
- A build that fails leaves an INVALID index behind, and its name is taken. The `MigrationStepError` names that index in `invalidIndexes` and in its message, with the statement to run: `DROP INDEX CONCURRENTLY "users_email_idx" before running again, the index is INVALID`. `sumak migrate up` then continues with the statement that failed. A plan from [`readLiveSchema()`](./cli.md#reading-the-live-schema-from-code) drops it and builds it again.

## Comparing with a stored schema

`serializeSchema()` turns a schema into JSON, and `diffSchemas()`, `planMigration()` and `applyMigration()` take that JSON as the "before" side.

```ts
import { diffSchemas, serializeSchema } from "sumak/migrate"
import { pgDialect } from "sumak/pg"

const stored = JSON.stringify(serializeSchema(before, pgDialect()))

diffSchemas(JSON.parse(stored), after, { dialect: pgDialect() })
```

## SQLite table rebuilds

SQLite's `ALTER TABLE` cannot change a type, a default, a key, STRICT and more. `planMigration` then builds the table anew, once for all of its changes:

```ts
import { defineSchema, integer, sumak, text } from "sumak"
import { planMigration } from "sumak/migrate"
import { sqliteDialect } from "sumak/sqlite"

const was = defineSchema({ tables: { items: { id: integer().primaryKey(), price: text() } } })
const now = defineSchema({ tables: { items: { id: integer().primaryKey(), price: integer() } } })
const lite = sumak({ dialect: sqliteDialect(), schema: now })

planMigration(lite, was, now, { allowDestructive: true })
```

```sql
CREATE TABLE "__sumak_new_items" ("id" integer PRIMARY KEY NOT NULL, "price" integer)
INSERT INTO "__sumak_new_items" (rowid, "id", "price") SELECT rowid, "id", "price" FROM "items"
DROP TABLE "items"
ALTER TABLE "__sumak_new_items" RENAME TO "items"
```

- NOT NULL and CHECK changes rebuild too, unless the dialect is `sqliteDialect({ version: "3.53" })` or later. `typeMigrations` and `backfill` give the expression a column is copied with.
- Plan from [`readLiveSchema()`](./cli.md#reading-the-live-schema-from-code): it carries triggers, AUTOINCREMENT, collations and the deferral of foreign keys over. A run that would lose a column, an index, a trigger, AUTOINCREMENT or a DEFERRABLE, ON CONFLICT or COLLATE clause stops and rolls back.
- A run that would lose a foreign key neither schema has throws `InvalidMigrationPlanError` with the name of the key and rolls back. Plan from `readLiveSchema()`, or declare the key in both schemas. In a migration file a [header](./migration-files.md#headers-of-a-file) lets the key go.
- `foreign_keys` is off during the run, so the rows of cascading children stay, and `PRAGMA foreign_key_check` has to come back empty before the commit. The run therefore needs its own transaction: it cannot be inside `db.transaction()` while foreign keys are on, nor use `transaction: false`.
- It is destructive only when a column is dropped or a type narrows.

## Ordering

Drops, then new tables (sorted by foreign-key dependency), then `ADD COLUMN` / `ALTER COLUMN` on the tables that stay. A table is dropped after the foreign keys that depend on it. `COMMENT` steps are planned only where the dialect stores comments.

## Namespaces and sequences

`schemas` lists the PostgreSQL (and SQL Server) namespaces besides the default one; a table key is `"name"` or `"namespace.name"`, and a key whose namespace is not listed throws `InvalidSchemaError`. `sequences` holds PostgreSQL sequences keyed the same way; the key is the database name.

```ts
import { defineSchema, integer, sequence, serial } from "sumak"

const schema = defineSchema({
  schemas: ["billing"],
  sequences: {
    "billing.invoice_no": sequence({ start: 1000, ownedBy: "billing.invoices.number" }),
  },
  tables: {
    "billing.invoices": { id: serial().primaryKey(), number: integer().notNull() },
  },
})
```

`sequence({ start, increment, minValue, maxValue, cache, cycle, as, ownedBy })` takes the options of `CREATE SEQUENCE`; `ownedBy` (`"<table key>.<column key>"`) is applied with `ALTER SEQUENCE ... OWNED BY` after the table exists. A column takes the next value through `defaultTo(sql\`nextval('billing.invoice_no')\`)`. The plan prints `CREATE SCHEMA`, then `CREATE SEQUENCE`, then `CREATE TABLE "billing"."invoices"`, and drops in the reverse order; dropping a namespace or a sequence needs `allowDestructive`. Foreign keys, indexes and comments name the namespace too. A sequence a `serial`or identity column owns is not part of the schema and is never read or diffed. MySQL and SQLite throw`UnsupportedDialectFeatureError`for`schemas`, for the DDL of a qualified key and for `sequences`; SQL Server takes `schemas`but not`sequences`. Queries on a qualified key print on every dialect, and the scope alias is the bare name: `({ invoices }) => ...`.

`readLiveSchema` reads the default namespace and every listed one (option `namespaces`, default the `schemas` of the schema; the CLI takes `namespaces` in its config) and returns qualified keys. A namespace the schema does not list is not read and not touched. `readLiveSchema` over namespaces is PostgreSQL only. `introspect(driver, "pg", { schema: ["public", "billing"] })` reads several namespaces; `generateSchemaCode` then writes `schemas`, the qualified keys and the sequences no column owns. The enums, functions, triggers, row level security and policies of every listed namespace are read too and matched by namespace, name and table (two tables of one name in two namespaces keep their own policies); a view in a listed namespace cannot be declared in `defineSchema`, so the generated code leaves it out with a `// TODO` line.

## Roles and grants

`roles` and `grants` describe PostgreSQL roles and their privileges on tables. `role()` takes `login`, `superuser`, `createdb`, `createrole`, `inherit`, `replication`, `bypassrls` and `connectionLimit`; there is no password option, a secret does not belong in a schema or a migration file. `grant(privileges, tableKey).to(roleKey)` takes `SELECT`, `INSERT`, `UPDATE`, `DELETE`, `TRUNCATE`, `REFERENCES`, `TRIGGER` or `ALL`, one or a list; column-level grants are not managed.

```ts
import { defineSchema, grant, integer, role, serial, sql } from "sumak"

const schema = defineSchema({
  roles: { app_user: role({ login: false }), report_reader: role({ login: true }) },
  grants: [
    grant(["SELECT", "INSERT"], "orders").to("app_user"),
    grant("SELECT", "orders").to("report_reader"),
  ],
  tables: { orders: { id: serial().primaryKey(), total: integer() } },
})
  .rls({ orders: "enable" })
  .policies(({ createPolicy }) => [
    createPolicy("own")
      .on("orders")
      .to("app_user")
      .using(sql`true`)
      .build(),
  ])
```

The plan creates the roles first, then the tables, then the grants and the policies that name the roles; it drops in the reverse order, revoking a role's grants before `DROP ROLE`. Once a schema lists `roles`, a policy's `.to(...)` takes only those keys and `public`, `current_user` and `session_user` (a type error otherwise, and `InvalidSchemaError` in JavaScript); a schema without `roles` takes any name. A grant to a role the schema does not list, or on a table it does not have, throws.

Roles belong to the whole database cluster, so `readLiveSchema` and the CLI read only the roles the schema lists, and never drop one: a role is dropped (`DROP ROLE`, behind `allowDestructive`) only in a plan between two schema values, where the removal is known. Removing a grant is `REVOKE` and is not gated. `DROP OWNED` and `REASSIGN OWNED` are never printed, so a role that still owns an object is refused by the database (`MigrationStepError`). `ALL` is the seven table privileges; the privileges a table's owner holds on its own table are not read back as grants. Other dialects throw `UnsupportedDialectFeatureError`. `introspect(driver, "pg", { roles: ["app_user"] })` (CLI: `sumak introspect --roles app_user`) reads those roles and their grants on the introspected tables, and `generateSchemaCode` writes `roles` and `grants`; a policy to a role that was not asked for is left out with a `// TODO` line.

## Tables in another database

`defineTable(name, columns, { catalog })` declares a table that lives in another database of the same server. It is typed and queryable, and it is outside the migration: `diffSchemas`, `planMigration`, `readLiveSchema`, `generateDDL` and the CLI never create, alter, drop, read or compare it, and a foreign key that points at it throws `InvalidSchemaError`. A plain table and a table with a catalog may print the same schema-qualified name.

```ts
import { defineSchema, defineTable, integer, serial, sumak } from "sumak"
import { mssqlDialect } from "sumak/mssql"

const schema = defineSchema({
  tables: {
    orders: { id: serial().primaryKey() },
    "dbo.invoices": defineTable(
      "dbo.invoices",
      { id: serial().primaryKey(), orderId: integer() },
      { catalog: "Billing" },
    ),
  },
})
const mssqlDb = sumak({ dialect: mssqlDialect(), schema })

mssqlDb.selectFrom("dbo.invoices").select("id").toSQL()
// SELECT [id] FROM [Billing].[dbo].[invoices]
```

SQL Server prints `[catalog].[schema].[table]`, the schema defaulting to `dbo`. MySQL prints a backtick-quoted `catalog.table`; there a database is the schema level, so a catalog together with a schema-qualified key throws `InvalidSchemaError` when `sumak()` is created. PostgreSQL and SQLite throw `UnsupportedDialectFeatureError` when a statement that names the table is printed. A plugin names the table by its key: `multiTenant({ tables: ["dbo.invoices"] })` for the key `"dbo.invoices"`. The namespace of such a key need not be in `schemas`.

## Foreign keys, MySQL types and existing databases

A column-level `.references()` creates a real, named foreign key on every dialect, MySQL included (`<table>_<column>_fkey`). A `serial()` column on MySQL is `int AUTO_INCREMENT` (`bigserial()`: `bigint AUTO_INCREMENT`), so the referencing column is a plain `integer()` / `bigint()`. When the diff meets a database built with the old types or without the keys, it plans a column type change and an `ADD CONSTRAINT`. A type change under a foreign key drops the key, changes both columns and adds the key again; it throws and names the key when only one side changes. MySQL commits every statement, so after a failure in between the key is missing until the migration runs again. [MIGRATION.md](../MIGRATION.md#ddl-and-migrations) lists the steps.
