# CLI

<!-- docs:use schema-as-code#catalog -->

The examples use the schema of [Schema as code](./schema-as-code.md).

The `sumak` command writes migration files, applies them, and reads a database into a schema. It has no dependencies. `sumak init` asks for the database and its client and writes two files, `sumak.config.ts` and `src/schema.ts`. The config of a project looks like this:

<!-- docs:file src/schema.ts
import { defineSchema, serial } from "sumak"

export const catalog = defineSchema({ tables: { members: { id: serial().primaryKey() } } })
-->

```ts
// sumak.config.ts
import { Pool } from "pg"
import { sumak } from "sumak"
import { defineConfig } from "sumak/cli"
import { pgDriver } from "sumak/drivers/pg"
import { pgDialect } from "sumak/pg"

import { catalog } from "./src/schema.ts" // defineSchema({ ... })

export default defineConfig({
  db: () =>
    sumak({
      dialect: pgDialect(),
      driver: pgDriver(new Pool({ connectionString: process.env.DATABASE_URL })),
      schema: catalog,
    }),
})
```

`db` is the `sumak()` instance of the app, or a function (also async) that returns one. The CLI takes its dialect, schema and driver, and closes the driver when the command ends; plugins, hooks and `onQuery` see no statement of the CLI. Node reads the config without a loader, and a relative import in it needs its extension (`./src/schema.ts`). `namespace` picks the PostgreSQL schema (default `public`); `namespaces` lists more PostgreSQL schemas to read (`migrate` defaults to the `schemas` of the schema definition).

```bash
sumak init --dialect pg --driver pg       # write the config and a first schema
sumak migrate generate --name add_posts   # write a migration file; opens no database
sumak migrate up                          # apply the files the database does not have
sumak migrate status                      # list the files and their state
sumak introspect                          # read the database, print a TypeScript schema
sumak doctor                              # check the config, the database and the files
```

| `sumak migrate …` | What it does                                                      | Database          |
| ----------------- | ----------------------------------------------------------------- | ----------------- |
| `generate`        | writes the difference between the last file and the schema        | none              |
| `up`              | applies the pending files                                         | changes it        |
| `status`          | lists the files as applied, pending, failed, modified or missing  | reads it          |
| `check`           | compares the files with the schema; `--against live` the database | none, or reads it |
| `verify`          | runs the pending files and rolls them back                        | changes nothing   |
| `hash`            | writes `sumak.sum` again after you edited or added a file         | none              |
| `baseline`        | records a first file for a database that has its tables already   | writes a record   |
| `squash`          | puts one file in the place of the older ones                      | none              |
| `push`            | changes the database to the schema, without files                 | changes it        |
| `plan`            | prints what `push` would run                                      | reads it          |

`sumak migrate` without a subcommand is an error. `sumak sql` checks, types and builds [SQL files](./sql-files.md#below-typescript-71). What you asked for goes to stdout; progress, questions, warnings and errors go to stderr, with the password of a connection string masked.

## Installing

CI installs the package with these managers and runs the command on a SQLite file with each of them:

| Installed with                         | Command                 |
| -------------------------------------- | ----------------------- |
| npm                                    | `npx sumak`             |
| pnpm                                   | `pnpm exec sumak`       |
| Yarn 4 with `nodeLinker: node-modules` | `yarn run sumak`        |
| Bun                                    | `bunx --bun sumak`      |
| npm, run by Deno                       | `deno run -A npm:sumak` |

In a Deno project with `node_modules`, set `"nodeModulesDir": "manual"` in `deno.json`, so that `npm:sumak` is the installed version.

## Starting a project: `init`

```bash
sumak init --dialect sqlite --driver better-sqlite3
```

| `--dialect` | `--driver`                                                         |
| ----------- | ------------------------------------------------------------------ |
| `pg`        | `pg`, `postgres`, `neon-http`, `aws-data-api`, `pglite`, `bun-sql` |
| `mysql`     | `mysql2`, `bun-sql`                                                |
| `sqlite`    | `better-sqlite3`, `node-sqlite`, `bun-sqlite`, `libsql`, `d1`      |
| `mssql`     | `mssql`                                                            |

- On a terminal `init` asks for a flag you leave out; without one it is an error.
- It installs nothing: it prints the install commands, with the versions sumak supports.
- When one of the two files exists nothing is written; `--force` overwrites both.

## When something is wrong: `doctor`

`sumak doctor` prints one line for each fact, and changes nothing:

```text
dialect: pg (version 15, assumed)
server: 17.6
driver: pg (pooled)
namespace: public
migration lock: free
plan: 2 statements (1 destructive)
migration files: 4 checked
```

It warns about a client or a server older than sumak supports, a driver without transactions, a likely rename and a schema that no migration file makes. A part that fails does not stop the others, and the exit code is then 1. `--offline` opens no database. Every command prints the stack and the causes of an error with `--verbose`.

## Several databases: `--env`

An entry of `environments` replaces the keys of the config it names, each one whole:

<!-- docs:setup
import { Pool } from "pg"
import { sumak } from "sumak"
import { defineConfig } from "sumak/cli"
import { pgDriver } from "sumak/drivers/pg"
import { pgDialect } from "sumak/pg"
-->

```ts norun
const connect = (connectionString: string | undefined) =>
  sumak({
    dialect: pgDialect(),
    driver: pgDriver(new Pool({ connectionString })),
    schema: catalog,
  })

export default defineConfig({
  db: () => connect(process.env.DATABASE_URL),
  environments: {
    staging: { db: () => connect(process.env.STAGING_DATABASE_URL) },
  },
})
```

```bash
sumak migrate up --env staging
```

Only the `db` of the chosen environment is called. A name the config does not have is an error.

## Drivers without transactions

`d1Driver` and `neonHttpDriver` have no transactions. `migrate generate`, `check`, `hash` and `squash` open no database and work with them.

- **Neon:** `introspect` works too. For the other `migrate` commands set `migrate.driver` to a driver with transactions, such as `pgDriver`.
- **D1:** the binding exists only in a Worker. Apply each file with `wrangler d1 execute <database> --remote --file <file>`.

## Without files: `push` and `plan`

`push` reads the live database, compares it with the schema and applies the difference at once. It suits a prototype or a test database. `plan` prints the same steps and changes nothing:

```bash
sumak migrate plan
sumak migrate push
```

- `plan` prints `-- no changes` when there is nothing to do. Each step begins with its kind, with `[destructive]` when it loses data and `[blocking]` when other sessions wait for it. Warnings, findings, a summary and the rows of each dropped table and column go to stderr.
- `plan` exits 1 when the rows of the database [forbid a step](./migrations.md#rows-that-forbid-a-step), and with `--fail-on warning` also on a warning. With `--check` it exits 2 when there is a step.
- `push` asks before it runs a step that loses data, as `up` does, and needs `--yes` without a terminal. The lock is free while the question is open; if the plan is another one after it, nothing runs.
- `push` writes no history, and warns when the database has one.
- Both work on all four databases. On MySQL the driver needs `transaction()`, because the read has to stay on one connection.

**What `push` and `plan` manage.** Tables and columns always. Enums, views, functions, triggers, `rls` and `policies` only when the schema declares that kind: a kind that is absent leaves the live objects of that kind untouched, an empty one (`.views(() => ({}))`) drops them all. A schema with only `tables` never touches views.

**`--allow-destructive`.** A live object the schema does not contain (table, column, view, function, trigger, policy, enum, RLS setting) is dropped by the diff. Without the flag `push` changes nothing, lists what would be dropped and exits 1. The flag allows the plan; `--yes` answers the question. `plan` always prints the full plan and warns on stderr.

**`plan --json`** prints one document on stdout, also when there are no steps:

```json
{
  "steps": [
    {
      "sql": "ALTER TABLE \"posts\" DROP COLUMN \"body\"",
      "kind": "alter_table",
      "destructive": true,
      "drops": [{ "object": "posts.body", "rows": 1204, "filled": 310 }]
    }
  ],
  "removals": ["column posts.body"],
  "warnings": [],
  "findings": []
}
```

`drops` is there only for a step that drops a table or a column. `filled` counts the rows with a value in the column, and is absent for a table. A count that could not be read is `null`.

**Warnings.** Printed to stderr as `warning: …`. They name what cannot be compared with the live database:

- table and column comments are set only when created;
- an existing view on MySQL and MariaDB, and an existing materialized view on PostgreSQL, is not compared: `--recreate-views` drops and creates each of them again;
- a collation, a deferrable key or an `ON UPDATE CURRENT_TIMESTAMP` that the schema does not mention, which [stays as it is](./schema.md#collation);
- a foreign key to an excluded table;
- on SQLite, a live column type that SQLite reads differently from the schema's, and on MySQL a `timestamp` column where the schema wants `datetime(6)`.

Views, policies, checks and defaults are compared as the database prints them. On PostgreSQL the schema is created in a scratch schema inside a transaction that is always rolled back; SQLite and SQL Server do the same with prefixed scratch tables, and MySQL uses temporary tables.

## Renames

A diff sees a renamed column as one that is gone and one that is new, and would lose its values. When a table loses a column and gains one of the same type, `generate` and `push` ask on a terminal:

```text
Is members.fullname now members.name? [y/N]
```

No drops the column. Without a terminal, and always in `plan`, the command stops, exits 1 and prints the flags:

```text
error: possible rename members.fullname -> members.name; pass --rename members.fullname=name or --no-rename members.fullname
```

| Flag                     | Meaning                                         |
| ------------------------ | ----------------------------------------------- |
| `--rename t.a=b`         | the column `a` of the table `t` is now `b`      |
| `--rename-table old=new` | the table `old` is now `new`                    |
| `--no-rename t.a`        | the column `a` is dropped, and `b` is a new one |

Each may repeat, and the names are those of the database. A renamed table is never guessed: without `--rename-table` it is a dropped table and a new one. When several columns could be the same one, the command says `ambiguous rename` and asks nothing; pass a flag for each.

A decision for every environment can be in the config, next to the values that a changed column needs. An entry can stay there after it was applied:

<!-- docs:setup
import { sql, sumak } from "sumak"
import { defineConfig } from "sumak/cli"
import { pgDialect } from "sumak/pg"

const appDb = sumak({ dialect: pgDialect(), schema: catalog })
-->

```ts norun
export default defineConfig({
  db: appDb,
  migrate: {
    renames: { columns: { "members.fullname": "name" }, tables: { purchases: "orders" } },
    typeMigrations: { "orders.price": { using: sql`price::integer` } },
    backfill: { "orders.owner": sql`'unknown'` },
  },
})
```

## Options and flags

<!-- docs:setup
import { Pool } from "pg"
import { sumak } from "sumak"
import { defineConfig } from "sumak/cli"
import { pgDriver } from "sumak/drivers/pg"
import { pgDialect } from "sumak/pg"
-->

```ts norun
export default defineConfig({
  db: () =>
    sumak({
      dialect: pgDialect(),
      driver: pgDriver(new Pool({ connectionString: process.env.DATABASE_URL })),
      schema: catalog,
    }),
  migrations: "./db/migrations",
  migrate: {
    driver: () => pgDriver(new Pool({ connectionString: process.env.DIRECT_DATABASE_URL })),
    shadow: () => pgDriver(new Pool({ connectionString: process.env.SHADOW_DATABASE_URL })),
    lockTimeoutMs: 60_000,
    ddlLockTimeoutMs: 5_000,
    safe: true,
    concurrentIndexes: true,
    exclude: ["other_svc_*"], // live tables and views to leave alone
  },
  introspect: { outFile: "src/schema.generated.ts", exclude: ["other_svc_*"] },
})
```

| Key                                     | What it sets                                                                                                     |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `migrations`                            | the directory of the files, default `./migrations`                                                               |
| `environments`                          | the keys `--env <name>` replaces (see [Several databases](#several-databases---env))                             |
| `namespace`                             | the PostgreSQL schema to migrate and read, default `public`; `sumak_migrations` is in it                         |
| `namespaces`                            | more PostgreSQL schemas to read; `push` and `plan` default to the `schemas` of the schema definition             |
| `migrate.driver`                        | the connection of `migrate`, instead of the driver of `db`                                                       |
| `migrate.shadow`                        | the empty database of `verify --shadow`                                                                          |
| `migrate.lock`                          | `"advisory"` (default), `false` or a lock of your own                                                            |
| `migrate.lockTimeoutMs`                 | how long to wait for the lock, default 30000                                                                     |
| `migrate.ddlLockTimeoutMs`              | how long one statement waits for a table lock                                                                    |
| `migrate.safe`                          | [constraints without a long lock](./migrations.md#constraints-without-a-long-lock-safe)                          |
| `migrate.concurrentIndexes`             | [concurrent indexes](./migrations.md#concurrent-indexes)                                                         |
| `migrate.enumRebuild`                   | rebuild a PostgreSQL enum that loses or reorders values; also needs `--allow-destructive`                        |
| `migrate.renames`                       | columns and tables with a new name (see [Renames](#renames))                                                     |
| `migrate.typeMigrations`                | how a column of another type gets its values                                                                     |
| `migrate.backfill`                      | the value of the old rows in a new NOT NULL column                                                               |
| `migrate.exclude`                       | live tables and views to leave alone                                                                             |
| `migrate.schemas`                       | patterns for more PostgreSQL schemas to read                                                                     |
| `migrate.recreateViews`                 | the default of `--recreate-views`                                                                                |
| `introspect.outFile`                    | where `introspect` writes; without it, stdout                                                                    |
| `introspect.casing`, `introspect.roles` | the defaults of `--casing` and `--roles`                                                                         |
| `introspect`                            | `include`, `exclude`, `schemas`, `types` (see [Choosing what is read](./introspection.md#choosing-what-is-read)) |

Behind a transaction pooler (PgBouncer with `pool_mode = transaction`) `push`, and `up` with a `-- sumak:transaction none` file, need a direct connection in `migrate.driver`: their lock belongs to a session.

| Command            | Flags                                                                                                 |
| ------------------ | ----------------------------------------------------------------------------------------------------- |
| `init`             | `--dialect <name>`, `--driver <name>`, `--force`                                                      |
| `doctor`           | `--offline`                                                                                           |
| `migrate generate` | `--name <name>` (a-z, 0-9 and _), `--allow-destructive`, `--fail-on warning`, the rename flags        |
| `migrate up`       | `--yes`, `--allow-unordered`, `--no-lock`                                                             |
| `migrate check`    | `--against live`                                                                                      |
| `migrate verify`   | `--shadow`                                                                                            |
| `migrate squash`   | `--through <id>`, `--drop-manual`                                                                     |
| `migrate push`     | `--allow-destructive`, `--yes`, `--recreate-views`, `--no-transaction`, `--no-lock`, the rename flags |
| `migrate plan`     | `--recreate-views`, `--json`, `--check`, `--fail-on warning`, the rename flags                        |
| `introspect`       | `--out <path>`, `--force`, `--print`, `--check`, `--casing auto\|snake_case\|none`, `--roles a,b`     |

The rename flags are `--rename`, `--rename-table` and `--no-rename`. Every command takes `--config <path>`, `--env <name>`, `--verbose` and `--help`. Without `--config` the environment variable `SUMAK_CONFIG` names the file, else it is the only `sumak.config.ts`, `.mts`, `.js` or `.mjs` of the working directory; two of them are an error. `sumak --version` prints the version. `status`, `hash` and `baseline` have no other flag. An unknown flag, or a flag of another command, exits 1:

```text
error: unknown flag --allow-destrucive (did you mean --allow-destructive?)
```

On SQLite `--no-transaction` also needs `--no-lock`, because its only lock is the transaction. MySQL is never wrapped in a transaction.

| Exit code | Meaning                                                                                                                                      |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| 0         | done                                                                                                                                         |
| 1         | an error, a refusal such as a missing `--yes`, a warning with `--fail-on warning`, or a file that `status` finds failed, modified or missing |
| 2         | `check`, `verify --shadow`, `plan --check`, `introspect --check` or `sql types --check` found a difference                                   |

`sumak introspect --out src/schema.generated.ts` writes a file, and needs `--force` to overwrite one. With `--check` it writes nothing and exits 2 when the file is missing or differs from the database. It writes a `defineSchema` module when the database has more than tables: triggers on any database, and enums, views, functions, RLS and policies on PostgreSQL (see [Introspection](./introspection.md#introspection)).

## Applying the files from a program

`createMigrator()` does what `sumak migrate up` does, with the same lock and history table. `readMigrationFiles()` reads the directory:

```ts norun
import { readMigrationFiles } from "sumak/cli"
import { createMigrator } from "sumak/migrate"

const migrator = createMigrator(live, { files: await readMigrationFiles("./migrations") })
const applied = await migrator.up()
// [{ id: "20261218143000", status: "applied" }]
```

`createMigrator()` uses no file system, so where there is none you can pass the files as text: `{ name: "20261218143000_add_tags.sql", sql: "CREATE TABLE tags (id integer PRIMARY KEY)" }`.

| Method     | What it returns                                                                                   |
| ---------- | ------------------------------------------------------------------------------------------------- |
| `up()`     | the files this run applied; `[]` when there was nothing to do                                     |
| `status()` | every file with `"applied"`, `"pending"`, `"failed"`, `"modified"` or `"missing"`; writes nothing |
| `check()`  | the same, with the files checked against `sumak.sum`; a file that differs has an `error`          |

The options are `files`, `allowUnordered`, `searchPath`, and `lock`, `lockTimeoutMs` and `ddlLockTimeoutMs` as in [Locks](./migrations.md#locks).

## Reading the live schema from code

<!-- docs:setup
import { sumak } from "sumak"
import { pgDialect } from "sumak/pg"

const shopLive = sumak({ dialect: pgDialect(), schema: catalog, driver })
-->

```ts norun
import { diffSchemas, readLiveSchema } from "sumak/migrate"

const live = await readLiveSchema(shopLive, catalog, { namespace: "public" }) // the instance has a driver
console.log(live.warnings, live.removals)
const nodes = diffSchemas(live.before, catalog, { allowDestructive: true })
```

`live.before` is the `before` side of the diff, `live.removals` lists the live objects the diff would drop, `live.warnings` is the list above. The options `exclude`, `schemas` and `recreateViews` are those of `migrate` in the config. A table that the schema declares and a pattern excludes throws `InvalidConfigError`.
