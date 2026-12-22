# Migrating sumak

Eight guides, newest first: [0.9 to 1.0](#09-to-10), [0.8 to 0.9](#08-to-09), [0.7 to 0.8](#07-to-08), [0.6 to 0.7](#06-to-07), [0.5 to 0.6](#05-to-06), [0.4 to 0.5](#04-to-05), [0.3 to 0.4](#03-to-04) and [0.2 to 0.3](#02-to-03). Code marked **Before** is the old version. Code marked **After** compiles against the new one.

- [From 0.3 with the codemod](#from-03-with-the-codemod)
- [0.9 to 1.0](#09-to-10)
  - [Node 24](#node-24)
  - [Computed values have their type](#computed-values-have-their-type)
  - [sum() and avg() follow their column](#sum-and-avg-follow-their-column)
  - [Values next to a computed column](#values-next-to-a-computed-column)
  - [Values on errors](#values-on-errors)
  - [Error messages](#error-messages)
  - [The operation of db.copyInto()](#the-operation-of-dbcopyinto)
  - [Names a database refuses](#names-a-database-refuses)
  - [Messages of a refused call](#messages-of-a-refused-call)
  - [truncateTable() is truncate()](#truncatetable-is-truncate)
  - [Migrations keep what the schema does not mention](#migrations-keep-what-the-schema-does-not-mention)
  - [Searches on SQLite](#searches-on-sqlite)
  - [Triggers and spatial columns in introspection](#triggers-and-spatial-columns-in-introspection)
  - [New in 1.0](#new-in-10)
- [0.8 to 0.9](#08-to-09)
  - [The config takes the sumak instance](#the-config-takes-the-sumak-instance)
  - [Statements that lose data need --yes](#statements-that-lose-data-need---yes)
  - [Renames stop the command](#renames-stop-the-command)
  - [Output and exit codes of the CLI](#output-and-exit-codes-of-the-cli)
  - [Database clients](#database-clients)
  - [Affected rows on SQLite](#affected-rows-on-sqlite)
  - [Bytes on MySQL and SQL Server](#bytes-on-mysql-and-sql-server)
  - [Drivers of your own](#drivers-of-your-own)
  - [New in the CLI](#new-in-the-cli)
- [0.7 to 0.8](#07-to-08)
  - [The migrate commands](#the-migrate-commands)
  - [Exit codes and output of the CLI](#exit-codes-and-output-of-the-cli)
  - [Database errors](#database-errors)
  - [Streams](#streams)
  - [Driver capabilities](#driver-capabilities)
  - [Transactions after a deadlock](#transactions-after-a-deadlock)
  - [Signals and time limits](#signals-and-time-limits)
  - [Statement names](#statement-names)
  - [Foreign keys in better-sqlite3](#foreign-keys-in-better-sqlite3)
  - [Named column checks](#named-column-checks)
  - [Rows a migration would fail on](#rows-a-migration-would-fail-on)
  - [Values read at every call](#values-read-at-every-call)
  - [Smaller changes in 0.8](#smaller-changes-in-08)
  - [New in 0.8](#new-in-08)
- [0.6 to 0.7](#06-to-07)
  - [Limits are parameters](#limits-are-parameters)
  - [queryLimit limits the statement only](#querylimit-limits-the-statement-only)
  - [Values in a PostgreSQL select list](#values-in-a-postgresql-select-list)
  - [Raw SQL and unknown columns](#raw-sql-and-unknown-columns)
  - [Logs, events and OpenTelemetry](#logs-events-and-opentelemetry)
  - [Migration locks](#migration-locks)
  - [Migration steps](#migration-steps)
  - [Introspection and the CLI](#introspection-and-the-cli)
  - [Generated DDL](#generated-ddl)
  - [Aggregates on MySQL and MariaDB](#aggregates-on-mysql-and-mariadb)
  - [Statements that threw and now run](#statements-that-threw-and-now-run)
  - [Smaller changes](#smaller-changes)
- [0.5 to 0.6](#05-to-06)
  - [Column names](#column-names)
  - [Removed names](#removed-names)
  - [Plugins](#plugins)
  - [Dialect versions](#dialect-versions)
  - [Statement and name limits](#statement-and-name-limits)
  - [MySQL upserts read the row alias](#mysql-upserts-read-the-row-alias)
  - [MySQL, SQLite and SQL Server types](#mysql-sqlite-and-sql-server-types)
  - [Enumerated text columns](#enumerated-text-columns)
  - [Migration plans](#migration-plans)
  - [Indexes](#indexes)
  - [Identity and application-side defaults](#identity-and-application-side-defaults)
  - [Namespaces](#namespaces)
  - [Column types](#column-types)
  - [PostgreSQL column types](#postgresql-column-types)
  - [Roles and grants](#roles-and-grants)
- [0.4 to 0.5](#04-to-05)
  - [Errors](#errors)
  - [Entries and names](#entries-and-names)
  - [Type errors](#type-errors)
  - [Values in and out](#values-in-and-out)
  - [0.5.1: plugins and tables whose key names a schema](#051-plugins-and-tables-whose-key-names-a-schema)
- [0.3 to 0.4](#03-to-04)
  - [Queries and printing](#queries-and-printing)
  - [Pipeline and plugins](#pipeline-and-plugins)
  - [Drivers and transactions](#drivers-and-transactions)
  - [Migrations and the CLI](#migrations-and-the-cli)
- [0.2 to 0.3](#02-to-03)
  - [Setup](#setup)
  - [Select](#select)
  - [Write](#write)
  - [Functions](#functions)
  - [DDL and migrations](#ddl-and-migrations)
  - [Plugins](#plugins-1)
  - [Types](#types)

## From 0.3 with the codemod

The codemod rewrites a project from 0.3 to 1.0. It comes with 1.0 and is not on npm yet; this page will give its command. Until then, install no package that offers it, and use the table and the guides below.

Commit first, and give it the whole project at once: a schema and the queries that use it change together. Then install the new sumak, make the changes it lists, and run your formatter, `tsc` and your tests. A second run changes nothing. The exit code is 1 when an argument or a file could not be read, and 0 otherwise, also when it lists changes.

| Before                                                                  | After                                                               |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `from "sumak/schema"`                                                   | `from "sumak"`                                                      |
| `import type { DDLNode } from "sumak"`                                  | `import type { DDLNode } from "sumak/ddl"`                          |
| `Selectable`, `Insertable`, `Updateable`                                | `InferSelectModel`, `InferInsertModel`, `InferUpdateModel`          |
| `SumakConfig` from `sumak/cli`                                          | `CliConfig`                                                         |
| `sumak({ optimizeQueries: true, rules: [rule] })`                       | `sumak({ optimize: { rules: [rule] } })`                            |
| `createOtelListener({ tracer, dbSystem: "postgresql", dbName: "app" })` | `createOtelListener({ tracer, namespace: "app" })`                  |
| `defineConfig({ dialect, driver, schema, outFile })`                    | `defineConfig({ db, introspect: { outFile } })`                     |
| `plugins: [camelCase()]` over `full_name: text()`                       | `casing: "snake_case"` over `fullName: text()`, also in the queries |
| `sumak migrate` and `sumak migrate up` in the scripts of `package.json` | `sumak migrate push`                                                |

Every other change it finds it leaves as it is, and prints the file, the line and the heading of this page. It does the same with a change of the table when it cannot be certain. `camelCase()` is rewritten only when the paths hold exactly one `defineSchema()` with every table and column written out and no views, functions, triggers or policies, every `sumak()` lists the plugin, and no file imports kysely; otherwise the output says what stands in the way.

It does not read `.vue`, `.svelte` and `.astro` files, and names those that import sumak. Look for `sumak migrate up` and `sumak generate` in shell scripts and CI files yourself.

## 0.9 to 1.0

1.0 needs Node 24, gives a computed value the type that its row type says, and keeps values out of errors. Run your tests after the update, not only `tsc`: most of the other changes make a value match a type it already had, so `tsc` does not find code that worked around the old value. The subsections go from what most programs meet to what few do.

### Node 24

**sumak needs Node 24 or newer.** `package.json` declares it in `engines`: npm warns on an older Node, and refuses the install with `engine-strict`. The minimum versions of Bun and Deno stay.

| Before                    | Now              |
| ------------------------- | ---------------- |
| `"node": ">=22.12"`       | `"node": ">=24"` |
| Node 22.12 or newer       | Node 24 or newer |
| `FROM node:22`            | `FROM node:24`   |
| `nodejs22.x` (AWS Lambda) | `nodejs24.x`     |

Raise Node where the program runs and in CI first, then update sumak. Node 24 reads a `sumak.config.ts` by itself: remove `NODE_OPTIONS=--experimental-strip-types` if you set it for the CLI. A program that stays on Node 22 stays on sumak 0.9. The codemod also runs on Node 22.12, so you can rewrite a project before you raise its Node.

### Computed values have their type

**Window functions, SQL functions, operators and `case_()` return the value that the row type says**, on every database. Before, sumak decoded columns, `count()`, `sum()`, `avg()` and a few more, and the rest came as the client returned it.

| Expression                                                          | Before                                  | Now                      |
| ------------------------------------------------------------------- | --------------------------------------- | ------------------------ |
| `rowNumber()`, `rank()`, `denseRank()`, `count().over()`            | a string on node-postgres               | `number`                 |
| `lag()`, `lead()`, `firstValue()`, `lastValue()`, `nthValue()`      | what the client returned                | the value of the column  |
| `greatest()`, `least()`, `case_()`                                  | what the client returned                | the value of the columns |
| `round()`, `abs()`, `extract()`, `x.add(1)`                         | a string on some clients                | `number`                 |
| `x.gt(1)`, `x.isNull()`, `exists(...)`, `and(...)` in a select list | `1` or `0` on MySQL, SQLite, SQL Server | `true` or `false`        |
| `now()`, `dateAdd()`, `dateSub()`                                   | text on SQLite                          | `Date`                   |
| `jsonQuery()`                                                       | text where the client returns text      | the parsed value         |

**Before**

```ts old
const rows = await db
  .selectFrom("files")
  .select(({ files }) => ({
    position: rowNumber().over({ orderBy: [files.id] }),
    previous: lag(files.size).over({ orderBy: [files.id] }),
    large: files.size.gt(1000n),
  }))
  .many()
// node-postgres: { position: "2", previous: "512", large: true }
// better-sqlite3: { position: 2, previous: 512, large: 1 }
```

**After**

<!-- docs:setup
import type { Driver } from "sumak"

declare const driver: Driver
-->

```ts norun
import { bigint, defineSchema, integer, sumak } from "sumak"
import { lag, pgDialect, rowNumber } from "sumak/pg"

const schema = defineSchema({
  tables: { files: { id: integer().primaryKey(), size: bigint().notNull() } },
})
const db = sumak({ dialect: pgDialect(), schema, driver })

const rows = await db
  .selectFrom("files")
  .select(({ files }) => ({
    position: rowNumber().over({ orderBy: [files.id] }),
    previous: lag(files.size).over({ orderBy: [files.id] }),
    large: files.size.gt(1000n),
  }))
  .many()
// every database: { position: 2, previous: 512n, large: true }
```

If you change nothing:

- A `Number(...)` around such a value still works, and you can delete it. A cast in the types, such as `row.large as unknown as number`, hides a comparison with `1` that is now false.
- JSON that you send to others changes with the value: `true` where MySQL, SQLite and SQL Server gave `1`.
- A whole number beyond 2^53 that the client returns as text throws `ResultDecodeError`. `bitAnd()` on MySQL and MariaDB meets this without any large value: over no rows it is 2^64 - 1. [Functions](./docs/functions.md#aggregates) shows how to get `null`.

`sqlFn()`, `unsafeSqlFn()`, `sql`, `.cast()` and `db.fn` return what the client gives, as before.

### sum() and avg() follow their column

**`sum()` and `avg()` take a `bigint()` or `numeric()` column without a cast, and return its type**: the sum of a `bigint()` column is a `bigint`, and the sum and the average of a `numeric()` column are strings. In 0.9 such a column was a type error, and the result was a rounded number.

| Column                        | `sum()` before                     | `sum()` now | `avg()` before                     | `avg()` now |
| ----------------------------- | ---------------------------------- | ----------- | ---------------------------------- | ----------- |
| `integer()`                   | `number`                           | `number`    | `number`                           | `number`    |
| `bigint()`                    | a type error, a number at run time | `bigint`    | a type error, a number at run time | `number`    |
| `numeric()`                   | a type error, a number at run time | `string`    | a type error, a number at run time | `string`    |
| any with `{ mode: "number" }` | `number`                           | `number`    | `number`                           | `number`    |

Each is `null` for a group without values. The same holds for `sum(x).over(...)`.

**Before**

```ts old
db.selectFrom("files").select(({ files }) => ({
  total: sum(files.price.cast<number>("numeric")), // number | null
  bytes: sum(files.size.cast<number>("bigint")), // number | null
}))
```

**After**

```ts
import { bigint, defineSchema, numeric, sumak } from "sumak"
import { pgDialect, sum } from "sumak/pg"

const db = sumak({
  dialect: pgDialect(),
  schema: defineSchema({ tables: { files: { price: numeric(10, 2), size: bigint() } } }),
})

// { total: string | null, bytes: bigint | null }
db.selectFrom("files")
  .select(({ files }) => ({ total: sum(files.price), bytes: sum(files.size) }))
  .toSQL()
// SELECT SUM("price") AS "total", SUM("size") AS "bytes" FROM "files"
```

If you change nothing:

- A sum with such a `.cast<number>()` stays a number.
- In JavaScript, or where `any` or an assertion hid the type error, the value changes and `tsc` does not find it. `total + 1` then joins text, and `JSON.stringify()` of a `bigint` throws a `TypeError`.
- A sum that is a number throws `ResultDecodeError` beyond 2^53. It was rounded before.

To get numbers without a cast, declare the column with `{ mode: "number" }`; the column itself is then a number too. In a `case_()` inside `sum()`, write `0n` next to a `bigint()` column, or the type is `bigint | number | null`.

### Values next to a computed column

A value compared with one of these is encoded by the codec of the column behind it, as it is next to the column itself:

- a column of a derived table or a CTE;
- `min()`, `max()`, `sum()`, `coalesce()` or `nullif()` of a column, also in HAVING;
- a `scalar()` subquery with one column.

If you change nothing, a `Date`, a `boolean` or a `bigint` in such a condition finds the right rows, and a value that the column refuses throws `InvalidParameterError`. The SQL changes only on SQLite, where a `bigint` is bound as text and text never equals a computed number:

**Before**

```sql
SELECT "id" FROM "files" GROUP BY "id" HAVING (MAX("size") = ?)
```

**After**

```ts
import { bigint, defineSchema, integer, sumak } from "sumak"
import { max, sqliteDialect } from "sumak/sqlite"

const db = sumak({
  dialect: sqliteDialect(),
  schema: defineSchema({ tables: { files: { id: integer().primaryKey(), size: bigint() } } }),
})

db.selectFrom("files")
  .select("id")
  .groupBy("id")
  .having(({ files }) => max(files.size).eq(5n))
  .toSQL()
// SELECT "id" FROM "files" GROUP BY "id" HAVING (MAX("size") = CAST(? AS INTEGER))
// params: ["5"]
```

### Values on errors

**A `ValidationError` of `validators()` has no `value` by default**, because an error often ends in a log. `errors: { params: true }` turns it on, as it does `DbError.params`.

**Before**

```ts old
if (error instanceof ValidationError) console.log(error.table, error.column, error.value)
```

**After**

```ts
import { defineSchema, sumak, text, validators } from "sumak"
import { pgDialect } from "sumak/pg"

const db = sumak({
  dialect: pgDialect(),
  schema: defineSchema({ tables: { users: { email: text().notNull() } } }),
  errors: { params: true },
  plugins: [validators({ users: true })],
})
```

If you change nothing, `error.value` is `undefined`. Its type is still `unknown`, so `tsc` does not find the places that read it.

A `ResultDecodeError` for a column with invalid JSON has no `cause` any more, because the error of the runtime quotes the text of the row. `table`, `column`, `codec` and `reason` are as before. `mysql2Driver` throws it too where it parses the JSON of a MariaDB column; that was a `DbError`.

### Error messages

Read `error.code` and the fields, not the message. These messages changed:

- Text from run time, such as an option name, a column name of a request or an odd CLI argument, is in double quotes, escaped and cut at 80 characters.
- SQL in a message is cut at 200 characters. `sql` of `NotFoundError`, `TooManyRowsError`, `DbError` and `MigrationStepError` is the whole statement.
- An `UnsupportedDialectFeatureError` says what to do and which databases run the statement, and `alternatives` holds those databases. On the MariaDB flavor it says `mariadb`, not `mysql`:

```text
0.9: TRUNCATE TABLE (SQLite has no TRUNCATE — use `db.deleteFrom(t).allRows()`) is not supported in sqlite
1.0: TRUNCATE TABLE is not supported in sqlite 3.45. Use DELETE without a WHERE and `.allRows()`. Run on pg, mysql, mariadb or mssql.
```

### The operation of db.copyInto()

An event of `db.copyInto()` has the operation `COPY` where the driver sends one; it was `INSERT`. The OpenTelemetry span is then named `COPY users`. Add it where a listener lists the writes, and to a `switch` over `QueryOperation` that must be complete:

```ts
import type { QueryOperation } from "sumak"

const writes: QueryOperation[] = ["INSERT", "UPDATE", "DELETE", "MERGE", "COPY"]
```

If you change nothing, a listener that counts writes by `INSERT` misses these.

### Names a database refuses

A NUL character in a table, column or alias name throws `UnsafeInputError` when the query is compiled, on every dialect. A character above U+FFFF, such as an emoji, throws on MySQL and MariaDB. Before, the server refused the statement. Rename the alias.

### Messages of a refused call

Two type errors have another text, which matters only to a test that compares it. Joining a table twice names it: `"users" is already in this query: pass an alias`. A `selectAll()` that is refused shows its message as a missing property, as every other refusal does.

### truncateTable() is truncate()

`ddl(db).truncateTable()` and the class `TruncateTableBuilder` of `sumak/ddl` are gone. `truncate()` prints the same SQL, and takes the schema with the name:

| Before                                     | After                                                   |
| ------------------------------------------ | ------------------------------------------------------- |
| `ddl(db).truncateTable("users")`           | `ddl(db).truncate("users")`                             |
| `ddl(db).truncateTable("events", "audit")` | `ddl(db).truncate({ name: "events", schema: "audit" })` |
| `TruncateTableBuilder`                     | `TruncateBuilder`                                       |

`.cascade()` and `.restartIdentity()` stay as they are. `tsc` finds every call.

### Migrations keep what the schema does not mention

A plan against a live database, such as that of `migrate push`, leaves these alone and prints a warning where the schema does not say them. If you change nothing, a plan has fewer steps than before.

- **Deferrable keys.** A foreign key or a unique key that is `DEFERRABLE` stays so, where PostgreSQL got a drop and an add and SQLite refused the rebuild; [`.deferrable(false)`](./docs/schema.md#keys-checked-at-commit) changes it back.
- **Collations.** A column keeps its `COLLATE`, where a type change reset it and SQLite refused the rebuild; [`.collate()`](./docs/schema.md#collation) with the name of the default changes it back.
- **`ON UPDATE CURRENT_TIMESTAMP`.** A MySQL column keeps the clause, where the plan had a `MODIFY COLUMN` that took it off; [`.onUpdateNow(false)`](./docs/schema.md#a-timestamp-the-database-updates) still does.
- **Introspection.** `sumak introspect` now writes these properties and the materialized views of PostgreSQL with [their indexes](./docs/schema-as-code.md#indexes-on-a-materialized-view), so its output changes and `introspect --check` exits 2 until you write the file again.

### Searches on SQLite

`textSearch()` on SQLite looks for the words of its query, in every column it is given. Before, it looked in the first column only and read the query as FTS5 syntax, so a user's `foo-bar` was an error and `title:x` searched another column. If you change nothing, `sql*` and `a OR b` no longer mean a prefix and an alternative. Pass `{ mode: "boolean" }` where you write FTS5 syntax yourself.

### Triggers and spatial columns in introspection

`sumak introspect` finds more, so its output changes and `introspect --check` exits 2 until you write the file again:

- The triggers of MySQL, MariaDB, SQLite and SQL Server, as [`.body()`](./docs/schema-as-code.md#other-dialects). A database that has one is then written as a finished `schema`, not as `tables`.
- An FTS5 table of SQLite, as one `fts5()` entry. Its shadow tables are not listed any more, and no plan drops them.
- A PostGIS column with a shape, as `geometry("Point", 4326)`, which reads GeoJSON. It was a `customType` that read text.
- The partitions of a PostgreSQL table, as `partitionBy` and `partitions`.

If you read the result of `introspect()` yourself: `typeArgs` of a column can hold a string.

### New in 1.0

Queries:

- [`relations(schema)`](./docs/relations.md#filter-count-and-order-by-a-relation) filters, counts and orders by related rows, and [`withComputed()`](./docs/schema.md#computed-fields) names an expression of a table.
- [PostGIS](./docs/postgis.md) and [ranges and multiranges](./docs/ranges.md) as typed columns with their functions, and [similar text](./docs/full-text-search.md#similar-text-pg_trgm) with `pg_trgm`.

Running them:

- [`withReplicas()`](./docs/running-queries.md#read-replicas) reads from replicas, and [`db.listen()`](./docs/running-queries.md#listening-to-a-channel) reads a channel of PostgreSQL.
- [`dataApiDriver`](./docs/drivers.md#rds-data-api) for the RDS Data API, and `capabilities.castParams` and `capabilities.listen` for [a driver of your own](./docs/drivers.md#writing-a-driver).

Schema and migrations:

- [Partitioned tables](./docs/schema.md#partitioned-tables), [`.deferrable()`](./docs/schema.md#keys-checked-at-commit), [`.collate()`](./docs/schema.md#collation), [`.onUpdateNow()`](./docs/schema.md#a-timestamp-the-database-updates) and [indexes on a materialized view](./docs/schema-as-code.md#indexes-on-a-materialized-view).
- [`fts5()`](./docs/full-text-search.md#sqlite) of `sumak/sqlite`, and [`.body()`](./docs/schema-as-code.md#other-dialects) of a trigger for MySQL, MariaDB, SQLite and SQL Server.
- [`CREATE`, `ALTER` and `DROP SEQUENCE` on MariaDB](./docs/ddl.md#sequences).

Other:

- [`t.rollback()`](./docs/testing.md#testing) of `testTransaction()`, for a test runner without `await using`.
- `MigrationStepError.invalidIndexes` after a failed [`CREATE INDEX CONCURRENTLY`](./docs/migrations.md).
- `SumOf<T>` and `AvgOf<T>` from the entry of each database, and `Problem` from `sumak`: [a type error with your own message](./docs/expressions.md#a-type-error-with-your-own-message).

## 0.8 to 0.9

The breaking changes of the CLI are in its config, in deploy scripts that apply statements which lose data, and in scripts that read its output. Change the config first: until then every command that reads it stops. Migration files, snapshots, `sumak.sum` and the history table stay as they are.

Without the CLI, check the version of your database client; the other changes to drivers meet few programs.

### The config takes the sumak instance

**`defineConfig` takes `db`, the `sumak()` instance of the app or a function that returns one.** `dialect`, `driver` and `schema` are gone, because the instance has them, and `outFile` is `introspect.outFile`.

**Before**

```ts old
import { Pool } from "pg"
import { defineConfig } from "sumak/cli"
import { pgDriver } from "sumak/drivers/pg"

export default defineConfig({
  dialect: "pg",
  driver: () => pgDriver(new Pool({ connectionString: process.env.DATABASE_URL })),
  schema: async () => (await import("./src/schema.ts")).schema,
  outFile: "./src/schema.generated.ts",
})
```

**After**

<!-- docs:file src/schema.ts
import { defineSchema, serial } from "sumak"

export const schema = defineSchema({ tables: { users: { id: serial().primaryKey() } } })
-->

```ts norun
import { Pool } from "pg"
import { sumak } from "sumak"
import { defineConfig } from "sumak/cli"
import { pgDriver } from "sumak/drivers/pg"
import { pgDialect } from "sumak/pg"

import { schema } from "./src/schema.ts"

export default defineConfig({
  db: () =>
    sumak({
      dialect: pgDialect(),
      driver: pgDriver(new Pool({ connectionString: process.env.DATABASE_URL })),
      schema,
    }),
  introspect: { outFile: "./src/schema.generated.ts" },
})
```

- With an old key every command stops: `the config takes the app's sumak instance since 0.9: defineConfig({ db })`.
- An app that exports its instance can pass it: `defineConfig({ db })`. The CLI closes its driver when the command ends. Plugins, hooks and `onQuery` see no statement of the CLI.
- `migrate.driver` and `migrate.shadow` are still functions that return a driver.
- The config is the default export. A named export `config` is not read any more.
- Without `--config`, two files such as `sumak.config.ts` and `sumak.config.mjs` in one directory are an error.

### Statements that lose data need --yes

**`migrate up` and `migrate push` ask before they run a statement that loses data, and refuse without a terminal.** Add `--yes` to the commands of a deploy that may drop something. `push` needs `--allow-destructive` as well, as before.

**Before**

```bash
sumak migrate up
sumak migrate push --allow-destructive
```

**After**

```bash
sumak migrate up --yes
sumak migrate push --allow-destructive --yes
```

Without the flag a CI job that has such a statement to run applies nothing and exits 1. A run with no such statement works as it did.

### Renames stop the command

**`migrate generate`, `push` and `plan` stop when a table loses a column and gains one of the same type.** They planned a drop and an add. `generate` and `push` ask on a terminal; elsewhere, and in `plan`, the command exits 1 and prints the flags to choose from:

```bash
sumak migrate generate --name name_users --rename users.fullname=name
sumak migrate generate --name name_users --no-rename users.fullname --allow-destructive
```

`migrate.renames` in the config does the same for every environment. See [Renames](./README.md#renames).

### Output and exit codes of the CLI

- Progress lines have no `✓` in front: `up` prints the names of the files on stderr and `1 applied` on stdout.
- `migrate plan` prints `-- alter_table [destructive]` for a step that loses data, where a line `-- destructive` stood above it. A summary and the rows of each dropped table and column are on stderr.
- A step of `migrate plan --json` that drops a table or a column has a new key `drops`. The other keys are the same.
- Exit code 2 also comes from the new flags `plan --check` and `introspect --check`. No command that exited 0 or 1 exits 2 without them.
- An unexpected error is one `error:` line too; the stack is printed with `--verbose`. The password of a connection string is masked.

### Database clients

**sumak names the versions of the database clients it supports.** They are optional peer dependencies: sumak still installs none. A package manager warns about, or refuses, a client outside its range.

| Client            | Range      |
| ----------------- | ---------- |
| `pg`              | `^8.11.0`  |
| `pg-cursor`       | `^2.10.0`  |
| `pg-copy-streams` | `>=6 <8`   |
| `mysql2`          | `^3.16.0`  |
| `better-sqlite3`  | `>=12 <14` |
| `mssql`           | `>=11 <13` |

Update an older client:

```bash
npm install "mysql2@^3.16.0"
```

### Affected rows on SQLite

**`betterSqlite3Driver` reports 0 affected rows for a statement that writes none.** SQLite keeps the count of the last write, and 0.8 returned that:

```ts old
await db.executeCompiledNoRows({ sql: "UPDATE users SET name = 'x'", params: [] }) // { affected: 3 }
await db.executeCompiledNoRows({ sql: "CREATE TABLE t (n INTEGER)", params: [] })
// 0.8: { affected: 3 }
// 0.9: { affected: 0 }
```

### Bytes on MySQL and SQL Server

- `mysql2Driver` gives the client a `Uint8Array` parameter as a `Buffer`. This matters only when you wrap the client and read its values.
- On SQL Server a null for a `varbinary` column has the type `varbinary` in `CompiledQuery.paramTypes`. A `switch` over `ParamType` needs a case for it.

### Drivers of your own

**`db.connection()` uses the `transaction()` of the driver that `pin()` hands out, when it has one.** Before, sumak sent BEGIN and COMMIT itself. A driver whose `pin()` hands out one without `transaction()` needs no change.

`capabilities.integers` is new and optional, see [Writing a driver](./README.md#writing-a-driver). [`driverContract()`](./README.md#checking-a-driver) of `sumak/testing` checks your driver.

### New in the CLI

- `sumak init` writes a config and a first schema for one of the databases and clients.
- `sumak doctor` checks the config, the database and the migration files.
- `--env <name>` takes the keys of `environments.<name>` in the config, and the variable `SUMAK_CONFIG` names the config file.
- `migrate.renames`, `migrate.typeMigrations` and `migrate.backfill` give the CLI what `diffSchemas()` takes. `introspect.casing` and `introspect.roles` are the defaults of the two flags.
- `migrate plan --check` is for a job that must find no difference between the schema and the live database, `introspect --check` for a generated schema file that must be up to date.

[CLI](./README.md#cli) describes every command.

## 0.7 to 0.8

0.8 adds migration files, gives database errors one class, cancels statements on the server, and streams rows on every database. The breaking changes are in the migration commands, in the errors you catch, in `.stream()` on PostgreSQL, and in drivers you wrote yourself. Change the commands of your deploy first, then run `tsc` and your tests. The subsections go from what most programs meet to what few do.

### The migrate commands

**`sumak migrate up` applies migration files. What it did before is `sumak migrate push`.** `sumak generate` is gone, and `sumak migrate` needs a subcommand.

| 0.7                                 | 0.8                                                                       |
| ----------------------------------- | ------------------------------------------------------------------------- |
| `sumak migrate`, `sumak migrate up` | `sumak migrate push`, with the same flags                                 |
| `sumak generate --out 001_init.sql` | `sumak migrate generate --name init`, or `sumak migrate plan` to print it |
| `sumak migrate plan`                | `sumak migrate plan`                                                      |

**Before**

```bash
sumak migrate up --allow-destructive
```

**After**, as before, without files:

```bash
sumak migrate push --allow-destructive
```

**After**, with files. Run the first command once for a database that has its tables already, then commit the directory `migrations`:

```bash
sumak migrate baseline
sumak migrate generate --name add_posts
sumak migrate up
```

- `baseline` needs a database that matches the schema. Run `sumak migrate plan` first, and `push` what it prints.
- `outFile` in the config is for `introspect` only. `migrations` is the directory of the files.
- `up` takes `--allow-unordered` and `--no-lock`. `--allow-destructive` belongs to `generate` and `push`, and an old deploy script that passes it to `up` exits 1.

[CLI](./README.md#cli) describes every command.

### Exit codes and output of the CLI

**Exit code 2 is new: `migrate check` or `migrate verify --shadow` found a difference.** 1 is an error, as before.

- `migrate plan` exits 1 when the rows of the database do not allow the plan. It exited 0.
- `migrate plan` writes `-- alter_table [blocking]` for a step that makes other sessions wait, and prints findings on stderr. A script that reads the output should use `--json`.
- An INVALID index on PostgreSQL, which a failed `CREATE INDEX CONCURRENTLY` leaves behind, is dropped and built again.

### Database errors

**An error of the database is a `DbError`.** It was the error of the client. That error is now the `cause`, and its code is `nativeCode`.

**Before**

```ts old
try {
  await db.insertInto("users").values({ name: "Ada", email: "ada@example.com" }).exec()
} catch (error) {
  if (error.code !== "23505") throw error
}
```

**After**

<!-- docs:prelude release
import { Pool } from "pg"
import { defineSchema, integer, serial, sumak, text } from "sumak"
import { pgDriver } from "sumak/drivers/pg"
import { pgDialect } from "sumak/pg"

const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      email: text().unique(),
      age: integer(),
    },
  },
})
const pool = new Pool()
const db = sumak({ dialect: pgDialect(), schema, driver: pgDriver(pool) })
-->

```ts norun
import { DbError } from "sumak"

try {
  await db.insertInto("users").values({ name: "Ada", email: "ada@example.com" }).exec()
} catch (error) {
  if (!(error instanceof DbError) || error.kind !== "unique") throw error
}
```

- `kind` is the same on every database: `unique`, `foreignKey`, `notNull`, `check`, `serialization`, `deadlock`, `timeout`, `cancelled`, `connection` or `unknown`.
- `error.code` is now a sumak code such as `SUMAK_DB_UNIQUE`. A comparison with `"23505"` or `"ER_DUP_ENTRY"` is never true: use `kind`, or `nativeCode`.
- The error in an `onQuery` event, the `cause` of a `MigrationStepError` and `rollbackError` are `DbError`s too.
- `sumak({ errors: { wrapDriverErrors: false } })` rejects with the client's own error, as 0.7 did.

### Streams

**`.stream()` no longer reads the whole result first. On PostgreSQL it needs the `cursor` option,** with the package `pg-cursor`. Without it the call throws `UnsupportedDriverFeatureError`.

**Before**

```ts old
const db = sumak({ dialect: pgDialect(), schema, driver: pgDriver(pool) })
```

**After**

<!-- docs:file node_modules/pg-cursor/index.d.ts
declare const Cursor: new (text: string, values?: any[], config?: any) => any
export default Cursor
-->

```ts norun
import Cursor from "pg-cursor"
import { sumak } from "sumak"
import { pgDriver } from "sumak/drivers/pg"
import { pgDialect } from "sumak/pg"

const db = sumak({ dialect: pgDialect(), schema, driver: pgDriver(pool, { cursor: Cursor }) })
```

- mysql2 streams from a pool or a connection of `mysql2/promise`. mssql and better-sqlite3 need nothing.
- While a stream is open in `db.transaction()` or `db.connection()`, another statement on that connection throws `InvalidQueryError`. Finish the loop first.

### Driver capabilities

**A driver you wrote yourself has to declare `capabilities`.** Without them `sumak()` throws `InvalidConfigError`. The four drivers of sumak have them.

**Before**

```ts old
const driver: Driver = {
  connection: "single",
  query: async (sql, params) => client.rows(sql, params),
  execute: async (sql, params) => ({ affected: await client.run(sql, params) }),
}
```

**After**

<!-- docs:setup
declare const client: {
  rows(sql: string, params: readonly unknown[]): Promise<Record<string, unknown>[]>
  run(sql: string, params: readonly unknown[]): Promise<number>
}
-->

```ts norun
import type { Driver } from "sumak"

const driver: Driver = {
  connection: "single",
  capabilities: {
    dialect: "pg",
    transactions: "interactive",
    savepoints: true,
    isolation: ["READ COMMITTED", "REPEATABLE READ", "SERIALIZABLE"],
    stream: false,
    cancel: "none",
    namedStatements: false,
    settings: false,
    copy: false,
  },
  query: async (sql, params) => client.rows(sql, params),
  execute: async (sql, params) => ({ affected: await client.run(sql, params) }),
}
```

| Capability        | Values                                                                                                                 |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `dialect`         | the database; a driver for another one than `dialect` of `sumak()` is refused                                          |
| `transactions`    | `"interactive"`, `"batch"` (the driver has `batch()`) or `"none"`                                                      |
| `savepoints`      | whether a transaction can have a nested one                                                                            |
| `isolation`       | the isolation levels it can set                                                                                        |
| `stream`          | `false`, or with a `stream()` method `"interleaved"` or `"exclusive"` (no other statement on the connection meanwhile) |
| `cancel`          | `"server"` stops the statement, `"local"` stops waiting for it, `"none"` does neither                                  |
| `namedStatements` | whether it keeps prepared statements by name                                                                           |
| `settings`        | whether it applies the `settings` of a transaction                                                                     |
| `copy`            | whether it has `copy()`                                                                                                |
| `maxParameters`   | optional: the most values one statement may bind                                                                       |

- What a driver does not declare throws `UnsupportedDriverFeatureError` before anything is sent. A buffered `.stream()` is no longer a fallback.
- A driver that may use several connections, has no `transaction()` and declares `"interactive"` is refused by `sumak()`. In 0.7 `db.transaction()` threw `TransactionNotSupportedError`.
- `stream()` gets `options.batchSize`. `close()`, if there is one, is called by `db.close()`; 0.7 never called it.

### Transactions after a deadlock

**A deadlock or a serialization failure ends the transaction, also when the callback catches it.** The same goes for a lock wait timeout on MySQL (1205). No further statement is sent, ROLLBACK is, and `db.transaction()` rejects with that error. In 0.7 the callback could go on, and on MySQL the rest was committed without the part before the error.

**Before**

```ts old
await db.transaction(async (trx) => {
  try {
    await trx.update("users").set({ age: 1 }).allRows().exec()
  } catch {
    await trx.update("users").set({ age: 1 }).allRows().exec()
  }
})
```

**After**

```ts norun
await db.transaction(
  async (trx) => {
    await trx.update("users").set({ age: 1 }).allRows().exec()
  },
  { retry: { attempts: 3 } },
)
```

`retry` runs the whole callback again in a new transaction after a deadlock or a serialization failure, so it must be safe to run twice. A lock wait timeout is not retried.

### Signals and time limits

**A signal stops the statement on the server where the driver can.** In 0.7 sumak only stopped waiting.

- A `pg.Pool` sends `pg_cancel_backend` over a short-lived connection outside the pool, and the cancelled connection is destroyed. Behind PgBouncer that connection cannot reach the right server process, so turn it off:

**Before**

```ts old
pgDriver(pool)
```

**After**

```ts norun
import { pgDriver } from "sumak/drivers/pg"

pgDriver(pool, { cancel: "local" })
```

- mysql2 does it with the option `cancelConnection`, a `pg.Client` with `cancelClient`. mssql always does. better-sqlite3 cannot stop a statement.
- There is no time limit unless you set one: `timeoutMs` on a run, or `sumak({ defaults: { timeoutMs: 5000 } })` for every statement. Past it the call rejects with `QueryTimeoutError`. The default does not apply to a transaction as a whole or to a migration, and `sumak()` refuses it with better-sqlite3.

[Runtime guarantees](./docs/runtime-guarantees.md) says for each driver what happens to the statement and the connection.

### Statement names

**The names of prepared statements changed.** A name is still `sumak_` and 12 hex digits, from another hash of the SQL text. Code that looks for old names in `pg_prepared_statements` must change. pg keeps at most 256 per connection now.

Behind a pooler that does not follow prepared statements, turn them off:

**Before**

```ts old
pgDriver(pool)
```

**After**

```ts norun
import { pgDriver } from "sumak/drivers/pg"

pgDriver(pool, { namedStatements: false })
```

### Foreign keys in better-sqlite3

**`betterSqlite3Driver` turns foreign keys on.** better-sqlite3 has them on by default, so this matters only where you turned them off.

**Before**

```ts old
db.exec("PRAGMA foreign_keys = OFF")
betterSqlite3Driver(db)
```

**After**

```ts norun
import Database from "better-sqlite3"
import { betterSqlite3Driver } from "sumak/drivers/better-sqlite3"

betterSqlite3Driver(new Database("app.db"), { foreignKeys: false })
```

### Named column checks

**A column check gets the name you give it.** 0.7 ignored the name when it created the column, and the database called the check `<table>_<column>_check`. A database made before 0.8 still has that name, so the next plan against it drops the check and adds it again:

```ts
import { defineSchema, integer } from "sumak"

defineSchema({
  tables: { users: { age: integer().check("age >= 0", { name: "ck_age" }) } },
})
```

```sql
ALTER TABLE "users" DROP CONSTRAINT "users_age_check"
ALTER TABLE "users" ADD CONSTRAINT "ck_age" CHECK (age >= 0)
```

Dropping a constraint counts as destructive: `sumak migrate push` needs `--allow-destructive`, and a plan in code needs `allowDestructive: true`. To avoid it, rename the constraint once, or take `{ name }` out of the schema. On PostgreSQL:

```sql
ALTER TABLE "users" RENAME CONSTRAINT "users_age_check" TO "ck_age";
```

Do either before `sumak migrate baseline`, which needs a database that matches the schema.

### Rows a migration would fail on

**A NULL under a new NOT NULL and duplicates under a new unique key throw `MigrationWouldFailError` before the first statement.** In 0.7 the statement ran and threw `MigrationStepError`.

**Before**

```ts old
try {
  await applyMigration(db, before, after)
} catch (error) {
  if (error instanceof MigrationStepError) console.error(error.sql)
}
```

**After**

<!-- docs:setup
import { defineSchema, text } from "sumak"

const before = defineSchema({ tables: { users: { email: text() } } })
const after = defineSchema({ tables: { users: { email: text().notNull() } } })
-->

```ts norun
import { applyMigration, MigrationStepError, MigrationWouldFailError } from "sumak/migrate"

try {
  await applyMigration(db, before, after)
} catch (error) {
  if (error instanceof MigrationWouldFailError) console.error(error.table, error.columns)
  if (error instanceof MigrationStepError) console.error(error.sql)
}
```

### Values read at every call

**A query compiled with `toCompiled()` calls the `userId` function of `audit()` and the functions of `defaults()` each time it runs.** 0.7 called them once, when the query was compiled, and sent that value for ever. Such a query is compiled again at every call.

### Smaller changes in 0.8

- `multiTenant({ tenantId })` has the type `{} | null | undefined | ((context) => unknown)`, not `unknown`. A function without a parameter works as before.
- An `onQuery` listener can get an `error` event with `txPhase` `"after-commit"` or `"after-rollback"`, without a start event. Only code that uses `afterCommit()` or `afterRollback()` sees it.
- `query()` of the better-sqlite3 driver resolves to `[]` for a statement that returns no rows. It threw.
- A SQLite table rebuild that would lose a foreign key the plan does not know throws `InvalidMigrationPlanError` and rolls back.

### New in 0.8

- Migration files, `createMigrator()`, `lintPlan()`, and plans that do not block on PostgreSQL. See [Migrations](./README.md#migrations) and [CLI](./README.md#cli).
- `db.batch()`, `db.insertMany()` and `db.copyInto()` for many statements or rows.
- `db.startTransaction()`, and `retry`, `settings`, `afterCommit()` and `afterRollback()` for transactions.
- `db.withContext()` gives plugins and hooks a value of the request.
- `db.close()` and `await using` close the pool. The `init` option of a driver runs once on each connection.

<!-- docs:use none -->

## 0.6 to 0.7

0.7 prints limits as parameters, reads related rows in one statement, runs many statements on databases that refused them, makes logs and spans safe by default, and rebuilds SQLite tables in a migration. Run `tsc`, then your tests, then plan a migration against each database. The SQL text of many statements changes, so tests that compare SQL need an update. The subsections go from what most programs meet to what few do.

### Limits are parameters

**`limit()` and `offset()` are bound.** Every page of a query has one text, so a prepared statement is reused.

**Before**

<!-- docs:prelude guide
import { boolean, createRule, defineSchema, integer, jsonb, serial, sumak, text } from "sumak"
import { mysqlDialect } from "sumak/mysql"
import { pgDialect } from "sumak/pg"

const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      email: text().unique(),
      age: integer(),
      active: boolean().notNull().defaultTo(true),
      meta: jsonb<{ plan: string }>(),
    },
    posts: {
      id: serial().primaryKey(),
      userId: integer().notNull(),
      title: text().notNull(),
      views: integer().notNull().defaultTo(0),
      published: boolean().notNull().defaultTo(false),
    },
    logs: { id: serial().primaryKey(), message: text().notNull() },
  },
})
const db = sumak({ dialect: pgDialect(), schema })
const mysqlDb = sumak({ dialect: mysqlDialect(), schema })
const myRule = createRule({ name: "my-rule", match: () => false, apply: (node) => node })
-->

```ts old
db.selectFrom("users").select("id").limit(10).toSQL()
// { sql: 'SELECT "id" FROM "users" LIMIT 10', params: [] }
```

**After**

```ts
import { defineSchema, serial, sumak } from "sumak"
import { pgDialect } from "sumak/pg"

const schema = defineSchema({ tables: { users: { id: serial().primaryKey() } } })
const db = sumak({ dialect: pgDialect(), schema })

db.selectFrom("users").select("id").limit(10).toSQL()
// { sql: 'SELECT "id" FROM "users" LIMIT $1', params: [10] }
```

- The limit that `.one()`, `.first()`, `queryLimit()` or a rewrite rule adds is bound too, and a limit counts toward `maxParameters`. The text of a view or a function body keeps the number.
- On SQL Server `.limit(10).offset(0)` now prints `OFFSET @p0 ROWS`, which needs an `orderBy()`. Add one, or leave the offset out.
- A driver of your own has to send a limit as an integer; one that binds every number as a float or as text fails.
- On PostgreSQL a named prepared statement can switch to a generic plan that does not know the limit. If a query gets slower, set `plan_cache_mode = force_custom_plan` for it.

### queryLimit limits the statement only

**`queryLimit()` no longer adds a limit to a subquery, a CTE, a set operation operand, the SELECT of an INSERT or the query of a view,** where it cut rows without a sign. With `queryLimit({ maxRows: 50 })`:

**Before**

```sql
SELECT "id" FROM "users" WHERE ("id" IN (SELECT "userId" FROM "posts" LIMIT 50)) LIMIT 50
```

**After**

```sql
SELECT "id" FROM "users" WHERE ("id" IN (SELECT "userId" FROM "posts")) LIMIT $1
```

Write `.limit(n)` on the nested query to keep the old limit.

### Values in a PostgreSQL select list

**A bound number, boolean or `Date` in a select list, in RETURNING or as a CASE result gets a cast, and the row holds its own type.** PostgreSQL read an uncast parameter as text.

**Before**

```ts old
db.selectFrom("users")
  .select({ one: val(1) })
  .toSQL()
// SELECT $1 AS "one" FROM "users", and the row is { one: "1" }
```

**After**

```ts
import { defineSchema, serial, sumak, val } from "sumak"
import { pgDialect } from "sumak/pg"

const schema = defineSchema({ tables: { users: { id: serial().primaryKey() } } })
const db = sumak({ dialect: pgDialect(), schema })

db.selectFrom("users")
  .select({ one: val(1) })
  .toSQL()
// SELECT $1::int4 AS "one" FROM "users"
// params: [1]

// The row is { one: 1 }
```

- The casts are `int4`, `float8`, `boolean` and `timestamptz`. A string, null, a placeholder and the select list of an `INSERT ... SELECT` get none. Remove a `Number()` you put around such a value.
- `round(x, n)` prints `ROUND("x"::numeric, n)::float8`. It was an error on a float column. A numeric with more digits than a `float8` holds loses them: write it with `sql`.
- `sql.json(value)` prints `$1::jsonb`, not `$1`.
- On every database `scalar(query)` decodes its value like the column it reads: `true` and a parsed JSON value on SQLite, where 0.6 gave `1` and text. Remove a `Boolean()` or `JSON.parse()` around it.

### Raw SQL and unknown columns

**Mistakes that reached the database throw when the query is built.**

- `undefined` or a function in `sql` and `db.raw` is a type error and throws `InvalidArgumentError`. Write `null` for NULL.
- An expression `sql` could not embed (`cannot inline a ... expression`) is now printed in place.
- Reading a column the table does not have throws `UnknownColumnError` with the nearest name, also in a view definition and in `onConflict([...])`. Only untyped code could do this. Declare the column in the schema, or name it with `sql`.
- Since 0.6.1 a raw predicate is printed in parentheses under AND and NOT: `WHERE ((a = 1 OR b = 2) AND ("id" = $1))`.

### Logs, events and OpenTelemetry

**`debugLogger` and OpenTelemetry spans no longer hold values unless you ask.**

`debugLogger` entries hold `params` as printed types and `error` as `{ name, code?, message? }`:

**Before**

```ts old
debugLogger({ sink: (entry) => console.log(entry.params, entry.error.message) })
```

**After**

```ts
import { debugLogger } from "sumak"

debugLogger({ params: "show", sink: (entry) => console.log(entry.params, entry.error?.message) })
```

The raw values and the raw error are on `onQuery` only.

`createOtelListener` follows the names of the OpenTelemetry database conventions, takes the system from the dialect, and has `namespace` in place of `dbName`:

**Before**

```ts old
createOtelListener({ tracer, dbSystem: "postgresql", dbName: "app" })
```

**After**

```ts
import { trace } from "@opentelemetry/api"
import { createOtelListener } from "sumak/otel"

createOtelListener({ tracer: trace.getTracer("app"), namespace: "app" })
```

| 0.6                                    | 0.7                                                   |
| -------------------------------------- | ----------------------------------------------------- |
| `db.system`                            | `db.system.name` (SQL Server: `microsoft.sql_server`) |
| `db.name`                              | `db.namespace`                                        |
| `db.operation`                         | `db.operation.name`                                   |
| `db.statement`                         | `db.query.text`                                       |
| `db.sumak.row_count`                   | `db.response.returned_rows`                           |
| `db.sumak.kind`, `db.sumak.tx_phase`   | removed; a transaction is one INTERNAL span           |
| the span name `SELECT postgresql`      | `SELECT users`                                        |
| status OK after a success              | status unset                                          |
| an exception with the driver's message | an exception with the name or code only               |

- An error a listener throws is printed once per listener with `console.error`. It was dropped. Pass `onQueryError` to handle it. `combineListeners` calls every listener and then throws the first error again.
- `operationOf(event)` returns `event.operation`: `undefined` for raw SQL, and `INSERT`, not `WITH`, for an INSERT with a CTE.
- The `statementName` of a compiled query is `sumak_` and a hash of its SQL, not a counter, so equal text has one name.
- `QueryEvent` has the new required fields `engine`, `tables`, `sensitiveParams`, `depth` and `attempt`, which matters to code that builds events. `OtelSpan.recordException` receives `{ name, message? }`.

### Migration locks

**The wait for the migration lock ends after 30 seconds.** PostgreSQL and MySQL waited for ever. Now the run throws `MigrationLockTimeoutError` and nothing was applied.

**Before**

```ts old
await applyMigration(db, before, after) // waits for as long as it takes
```

**After**

<!-- docs:setup
import type { Driver } from "sumak"

const driver: Driver = {
  connection: "single",
  capabilities: {
    dialect: "pg",
    transactions: "interactive",
    savepoints: true,
    isolation: ["READ COMMITTED", "REPEATABLE READ", "SERIALIZABLE"],
    stream: false,
    cancel: "none",
    namedStatements: false,
    settings: false,
    copy: false,
  },
  query: async () => [],
  execute: async () => ({ affected: 0 }),
}
-->

```ts
import { defineSchema, serial, sumak, text } from "sumak"
import { applyMigration } from "sumak/migrate"
import { pgDialect } from "sumak/pg"

const before = defineSchema({ tables: { users: { id: serial().primaryKey() } } })
const after = defineSchema({ tables: { users: { id: serial().primaryKey(), name: text() } } })
const db = sumak({ dialect: pgDialect(), schema: after, driver })

await applyMigration(db, before, after, { lockTimeoutMs: 600_000 }) // ten minutes
```

- The lock was not held on MariaDB, nor on SQL Server after a `LOCK_TIMEOUT`, so two deploys could run at once. Now the second one waits.
- SQLite waits 30 seconds for another writer, not the busy timeout of the driver. better-sqlite3 blocks the event loop while it waits: pass a smaller `lockTimeoutMs` inside a serving process. The error is `MigrationLockTimeoutError` with the `SQLITE_BUSY` error as its `cause`.
- A hand-written test driver has to answer the lock statement in `query()`: `[{ locked: true }]` for `pg_try_advisory_*lock`, `[{ code: 1 }]` for `GET_LOCK`, `[{ code: 0 }]` for `sp_getapplock`.

### Migration steps

**Changes that threw are planned now.**

| Change                                                                              | 0.6                               | 0.7                                                                   |
| ----------------------------------------------------------------------------------- | --------------------------------- | --------------------------------------------------------------------- |
| SQLite: a type, default, key, generated column, STRICT or WITHOUT ROWID             | threw                             | the table is rebuilt                                                  |
| SQLite: a named constraint, `oneOf`, NOT NULL                                       | `ALTER TABLE`, refused below 3.53 | the table is rebuilt, unless `sqliteDialect({ version: "3.53" })`     |
| SQLite: column-level `.unique()`, `.references()`, `.check()` on an existing column | a warning, no step                | the table is rebuilt                                                  |
| MySQL, MariaDB: the type of a column under a foreign key                            | threw                             | the key is dropped and added again; throws when one side only changes |
| PostgreSQL: a new enum value                                                        | in the transaction of the plan    | committed first, in a transaction of its own                          |

- The first plan on SQLite after the upgrade can hold rebuilds for differences that were only warnings. Read it with `sumak migrate plan` before you apply it.
- With a new enum value a plan is several transactions, so `MigrationStepError.applied` can hold statements with `transaction: true` too.
- `MigrationPlan` has the required field `modes`. Code that builds a plan object by hand adds it.

### Introspection and the CLI

**`sumak introspect` does not overwrite a file.** It exits 1 with `src/schema.generated.ts exists; pass --force to overwrite it`, also for the `outFile` of the config.

**Before**

```bash
sumak introspect --out src/schema.generated.ts
```

**After**

```bash
sumak introspect --out src/schema.generated.ts --force
```

- Types are read exactly, so a generated file changes: `varchar(10)` was `varchar()` or `text()`, and a SQL Server `varchar(max)`, which was `text()`, is a `customType`. `IntrospectedColumn.dataType`, `typeArgs` and `customType` change with it.
- A default the generator left as `// TODO: DEFAULT ...` is now `.defaultTo(sql`...`)`. Generated columns, indexes, composite keys and comments are written too.
- An undeclared namespace passed in `namespaces` is dropped only when the schema lists `schemas`, and it is then in `removals`.
- An existing view that cannot be compared has a warning line of its own; `--recreate-views` creates it again.
- `sumak --help` exits 0. It exited 1.

### Generated DDL

- `generateDDL` on PostgreSQL returns `CREATE TYPE ... AS ENUM` for the enums of the schema, before the tables. Remove your own statement for the type, or pass `{ ifNotExists: true }`.
- A generated column prints as `[total] AS (a + b) PERSISTED` on SQL Server, and on MySQL the generation clause comes before `NOT NULL`.

### Aggregates on MySQL and MariaDB

**`stringAgg` and `jsonAgg` are no longer cut without an error, and their SQL text changes.**

**Before**

```sql
SELECT JSON_ARRAYAGG(`id`) AS `ids` FROM `posts`
```

**After (MariaDB)**

```sql
SET STATEMENT group_concat_max_len=4294967295 FOR SELECT JSON_ARRAYAGG(`id`) AS `ids`, @@max_allowed_packet AS `sumak_packet` FROM `posts`
```

- sumak removes `sumak_packet` from the rows. Code that runs the text of `.toSQL()` itself sees the column.
- A result that reached `max_allowed_packet` throws `ResultDecodeError`: aggregate fewer rows or raise the setting.
- `stringAgg` on MySQL carries `/*+ SET_VAR(group_concat_max_len=4294967295) */`. MySQL ignores the hint in a view.

### Statements that threw and now run

These compiled to `UnsupportedDialectFeatureError` or a type error on some databases and now print SQL: `distinctOn`, lateral joins and row locks on SQL Server, `onConflict` on SQL Server, `update().from()` on MySQL, `deleteFrom().using()` everywhere, `orderBy()` with `limit()` on an UPDATE or DELETE, NULLS FIRST / LAST, `.filter()`, `like(..., { insensitive: true })` outside SQLite, and `.at()` / `.text()` on SQL Server.

- Remove a `// @ts-expect-error` over such a call.
- `supportsFeature()` and `dialectsForFeature()` answer yes for more databases, so code that branches on them takes the other branch:

| Feature                                                                               | New in                              |
| ------------------------------------------------------------------------------------- | ----------------------------------- |
| `DISTINCT_ON`, `FILTER_WHERE`                                                         | every dialect                       |
| `LATERAL_JOIN`, `FOR_UPDATE`, `FOR_UPDATE_OF`, `SKIP_LOCKED`, `NOWAIT`, `ON_CONFLICT` | `mssql`                             |
| `UPDATE_ORDER_LIMIT`                                                                  | `pg`, `mssql`                       |
| `ILIKE`                                                                               | `mysql` (MariaDB included), `mssql` |
| `JSON_ARROW`, `JSON_PATH_ARROW`                                                       | `mssql`                             |

### Smaller changes

- **Node.** `package.json` declares `"engines": { "node": ">=22.12" }`. Node 20 happened to work.
- **SQL Server.** `greatest()` and `least()` throw unless the dialect is `mssqlDialect({ version: 2022 })`; a 2019 server refuses them. `tuple()` outside a comparison throws. `isJson()` accepts a string, a number, a boolean and null, not only an object or an array.
- **Tuples.** `tuple(a, b).in(rows)` takes one array per row, `.in([[1, 2], [3, 4]])`, as its type said. It used to throw.
- **Hand-built nodes.** `UpdateNode.from` and `DeleteNode.using` are a table, a subquery or a VALUES clause: check `type === "table_ref"` before you read `name`. A second `.from()` or `.using()` adds a source; it threw.
- **MySQL.** `orderBy()` or `limit()` on an UPDATE with a join throws `ConflictingClausesError`, not `UnsupportedDialectFeatureError`.
- **Plugins.** The `transformResult` of a plugin with `perRow: true` also gets nested rows. `result:transform` hooks still run once, on the rows of the statement.
- **Types.** `unnest()` returns `UnnestExpression<T>`, a subclass of `Expression<T>`.

## 0.5 to 0.6

0.6 gives a column a TypeScript key and a database name, makes a dialect carry the server version it targets (MariaDB is a flavor of the MySQL dialect), and adds namespaces, sequences, roles, identity columns and more column types. Run `tsc`, then your tests, then plan a migration against each database: a live schema that matches yours should plan no step, and the subsections below name the cases where it does (`timestamp()` on MySQL, an identity column, a plan with more steps). The changes that throw do so when the query is compiled or the DDL is printed, not at import time. The subsections go from what most programs meet to what few do.

### Column names

**`casing` and `.name()` map keys to database names; the `camelCase` plugin is gone.** The AST, hooks, plugin options and result rows hold keys; one pass maps them to database names right before the printer. `selectAll()` and `returningAll()` are aliased to the keys. `generateDDL`, indexes, constraints, `diffSchemas` and `planMigration` use the database names, so a live snake_case table diffs to no step.

**Before**

```ts old
const schema = defineSchema({
  tables: { users: { id: serial().primaryKey(), created_at: timestamp() } },
})
const db = sumak({ dialect: pgDialect(), schema, plugins: [camelCase()] })
```

**After**

```ts
import { defineSchema, serial, sumak, timestamp } from "sumak"
import { pgDialect } from "sumak/pg"

const schema = defineSchema({
  casing: "snake_case",
  tables: { users: { id: serial().primaryKey(), createdAt: timestamp() } },
})
const db = sumak({ dialect: pgDialect(), schema })
```

- Rewrite the keys of the schema and of every query, hook and plugin option to the TypeScript key. A column whose name does not follow the casing takes `.name("db_name")`.
- The `camelCase` plugin is removed and `camelCase` is no longer exported. A custom plugin with `transformResult` can still rename the keys of a row.
- `renames`, `typeMigrations` and `backfill` are keyed by database names (`"users.full_name"`).
- A hand-built AST node is read as keys. A node that already holds a database name keeps printing as written unless that name is also another column's key.
- An unqualified column that two joined tables print differently throws `InvalidQueryError`: qualify it with the alias. A `selectAll()` that has to be written out because a table's names differ from its keys throws `InvalidQueryError` when it also reads a source whose columns are unknown: list the columns.
- `defineSchema()` throws `InvalidSchemaError` for an unknown input key, two keys that print one name, an empty name, and a `defineTable(name)` stored under a different key.
- After-hooks (`query:after`) see the node that was printed: database names.
- `generateSchemaCode` takes `casing: "auto" | "snake_case" | "none"` (default `auto`) and `sumak introspect` takes `--casing`. With `auto`, a live schema whose columns all fit snake_case is written with `casing: "snake_case"` and camelCase keys; pass `none` for the old output.

### Removed names

**What 0.5 deprecated is gone.**

| 0.5                                               | 0.6                                                                 |
| ------------------------------------------------- | ------------------------------------------------------------------- |
| `import { text } from "sumak/schema"`             | `import { text } from "sumak"`                                      |
| `Selectable<T>`, `Insertable<T>`, `Updateable<T>` | `InferSelectModel<T>`, `InferInsertModel<T>`, `InferUpdateModel<T>` |

### Plugins

**A plugin's default column is a database name and must exist.** `softDelete`, `multiTenant`, `optimisticLock` and `audit` resolve `deleted_at`, `tenant_id`, `version`, `created_at`, `updated_at`, and with `userId` also `created_by` and `updated_by`, through the name map on every listed table. A missing one throws `InvalidConfigError` at `sumak()` and `db.use()`; name another column with the plugin's `column`, `createdAt`, `updatedAt`, `createdBy` or `updatedBy` option, which takes a key. `SumakPlugin` gains an optional `bind(schema)`.

### Dialect versions

**A dialect carries the server version it targets, and MySQL has a MariaDB flavor.** `pgDialect({ version: 17 })`, `mysqlDialect({ flavor: "mariadb", version: "11.4" })`, `sqliteDialect({ version: "3.45" })` and `mssqlDialect({ version: 2022 })` say which server the SQL is for. With no argument a dialect is the oldest release sumak supports: PostgreSQL 15, MySQL 8.4, MariaDB 10.11, SQLite 3.45, SQL Server 2019. A feature newer than that release throws `UnsupportedDialectFeatureError` when the query is compiled until you pass the version. Set `version` to the oldest server you run; on SQL Server use the lower of the server version and the database compatibility level.

**Before**

```ts old
const db = sumak({ dialect: pgDialect(), schema })
db.mergeInto("users")
  .using("staging", "s", ({ users, s }) => users.id.eq(s.userId))
  .whenMatched()
  .delete()
  .returning("id")
```

**After**

```ts
import { defineSchema, integer, serial, sumak } from "sumak"
import { pgDialect } from "sumak/pg"

const schema = defineSchema({
  tables: { users: { id: serial().primaryKey() }, staging: { userId: integer() } },
})
const db = sumak({ dialect: pgDialect({ version: 17 }), schema })
db.mergeInto("users")
  .using("staging", "s", ({ users, s }) => users.id.eq(s.userId))
  .whenMatched()
  .delete()
  .returning("id")
```

A literal version also narrows the types: `RETURNING` on a `MERGE` is a type error on `pgDialect()` and `pgDialect({ version: 16 })`, and compiles on `pgDialect({ version: 17 })`. A version held in a `string` or `number` variable is checked when the query is compiled, and the types follow the oldest release.

What now needs a version:

| Database   | Feature                                                                                                                     | Needs  |
| ---------- | --------------------------------------------------------------------------------------------------------------------------- | ------ |
| PostgreSQL | `ANY_VALUE`, `IS JSON` (also with `SCALAR` / `ARRAY` / `OBJECT`), `SYSTEM_USER`                                             | 16     |
| PostgreSQL | `MERGE ... RETURNING`, `JSON_VALUE`, `JSON_QUERY`, `JSON_EXISTS`, `JSON_VALUE ... RETURNING`                                | 17     |
| SQL Server | `DATE_TRUNC`, `JSON_BUILD_OBJECT`, `JSON_EXISTS`, `IS JSON SCALAR / ARRAY / OBJECT`, `LTRIM` / `RTRIM` with a character set | 2022   |
| MariaDB    | `RETURNING` on `UPDATE`, `WITH` in front of `UPDATE` or `DELETE`                                                            | 13.0   |
| MariaDB    | `->` and `->>` JSON operators                                                                                               | 13.1   |
| SQLite     | `ALTER TABLE ADD CONSTRAINT` and `DROP CONSTRAINT`                                                                          | 3.53.0 |

Other changes with it:

- `mysqlDialect({ flavor: "mariadb" })` is a MariaDB target (`db.dialect.name` stays `"mysql"`, `db.dialect.flavor` is `"mariadb"`). `RETURNING` on `INSERT` and `DELETE` prints on MariaDB from 10.11 and still throws on MySQL; `FOR SHARE` prints `LOCK IN SHARE MODE`; a `VALUES` table prints without `ROW` (a column list from 11.8, a `UNION ALL` of `SELECT`s before); `JSON_QUERY` prints. `CAST(... AS JSON)`, `ANY_VALUE`, `LATERAL`, `GROUPING()`, `REGEXP_LIKE`, `EXPLAIN ANALYZE` and `EXPLAIN FORMAT=TREE` throw on MariaDB. A named column `check` is a table-level `CONSTRAINT` on MariaDB.
- A MySQL `VALUES` table prints `VALUES ROW(?, ?), ROW(?, ?)`; the old `VALUES (?, ?)` form is a syntax error on MySQL 8.4.
- `CAST(... AS JSON)` throws on MariaDB only; bind the value with `sql.json()`, or write it to a json column.
- `EXPLAIN ANALYZE` on SQLite no longer type-checks or prints; SQLite has no such statement.
- The CLI uses the dialect of a `sumak()` instance that `schema()` returns, so a migration can target MariaDB or a newer version. It used the defaults of `dialect` before. An instance for another database than `dialect` names throws `CliError`.
- `pgDialect` and `mysqlDialect` are generic over their options, so a union of the factories is not callable. Write `{ pg: () => pgDialect(), mysql: () => mysqlDialect() }`, not `{ pg: pgDialect, mysql: mysqlDialect }`. The factories throw `InvalidConfigError` (`dialect.version`, `dialect.flavor`) for an unknown option, a version below the oldest supported, or a flavor other than `"mysql"` and `"mariadb"`.
- `FEATURES` entries are `{ label, dialects, since, hint }`: `since` is the first version per engine (`pg`, `mysql`, `mariadb`, `sqlite`, `mssql`) and `hint` is the way forward. `supportsFeature(dialect, name)` and `assertFeature(dialect, name)` take a dialect value and read its version; given a name (`"pg"`) they answer for the oldest supported release. New entries: `CAST_AS_JSON`, `JSON_RETURNING_CLAUSE`, `WITH_BEFORE_UPDATE_DELETE`, `SYSTEM_USER_FN`, `ALTER_TABLE_CONSTRAINTS`, `ROLES` and the `INDEX_*` entries for the index options; `USER_FNS` no longer covers `SYSTEM_USER`.
- The `Dialect` value has new fields: `flavor`, `engine`, `version` (`{ raw, major, minor }`), `versionGiven`, `capabilities` and `supports(feature)`. A `Dialect` you built by hand needs them; build it with the factories.
- `UnsupportedDialectFeatureError` has `alternatives` (the dialects that have the feature) and, for a feature that exists in a newer release, `since`. The message names the dialect and version, the hint and where to run it: `RETURNING is not supported in mysql 8.4. Read the row back with a SELECT in the same transaction, or use \`insertId\` on MySQL. Run on pg, mariadb or sqlite.`; a feature a newer release has reads `RETURNING / OUTPUT on MERGE needs PostgreSQL 17 or later; this dialect is 15.` followed by the hint.
- `db.dialect.capabilities` is a frozen record of what the database allows (`maxParameters`, `maxIdentifierLength`, `maxRowsPerValues`, `nativeBoolean`, `returning`, `upsert`, `transactionalDdl`, ...). sumak checks the parameter, row and name limits in it: see [Statement and name limits](#statement-and-name-limits).
- New exports: the types `Dialect`, `DialectVersion`, `Engine` and `Capabilities` from `sumak`, and `PgOptions`, `MysqlOptions`, `SqliteOptions`, `MssqlOptions` from the dialect entries.

### Statement and name limits

**A statement that binds too many values, and a name that is too long, throw when the query is compiled.** The database would refuse the statement, or on PostgreSQL cut the name without a word. `.toSQL()`, `.many()`, `.exec()`, `.toCompiled()` and `db.compile()` all check.

| Limit                           | PostgreSQL | MySQL, MariaDB | SQLite | SQL Server |
| ------------------------------- | ---------- | -------------- | ------ | ---------- |
| Bound values in one statement   | 65535      | 65535          | 32766  | 2098       |
| Rows in one `INSERT ... VALUES` | none       | none           | none   | 1000       |
| A table, column or index name   | 63 bytes   | 64 characters  | none   | 128 chars  |
| An alias                        | 63 bytes   | 255 characters | none   | 128 chars  |

**Before**

```ts old
// 70000 bound values: the driver or the server fails
await db.insertInto("events").values(rows).exec()
```

**After**

```ts
import { defineSchema, integer, sumak } from "sumak"
import { pgDialect } from "sumak/pg"

const schema = defineSchema({ tables: { events: { id: integer() } } })
const db = sumak({ dialect: pgDialect(), schema })
const rows = Array.from({ length: 70000 }, (_, id) => ({ id }))

// ParameterLimitError: INSERT INTO "events" binds 70000 parameters; pg allows 65535. Split the rows into several inserts
for (let i = 0; i < rows.length; i += 5000) {
  await db
    .insertInto("events")
    .values(rows.slice(i, i + 5000))
    .exec()
}
```

- SQL Server accepts 2100 parameters, and the driver spends two of them on `sp_executesql`, so a statement can bind 2098.
- `ParameterLimitError` (`SUMAK_DIALECT_PARAM_LIMIT`) has `dialect`, `limit`, `count` and `kind` (`"parameters"`, or `"rows"` for the 1000 rows of SQL Server). `LIMIT` and `OFFSET` are printed as numbers and are not counted.
- `sumak({ maxParameters })` sets the limit, a positive integer. Lower it for a pooler or proxy that allows less; raise it only when you know your server allows more. `db.dialect.capabilities` is not changed.
- `IdentifierTooLongError` (`SUMAK_DIALECT_IDENTIFIER_LENGTH`) has `dialect`, `identifier`, `limit` and `unit` (`"bytes"` on PostgreSQL, `"characters"` elsewhere). A name you wrote is never shortened. Rename it, or give the column a shorter `.name()`.
- Constraint names that sumak generates (`<table>_<column>_key`, `_check`, `_fkey`) are at most 63 UTF-8 bytes on every database; a longer one is cut to 54 bytes, `_` and 8 hex digits of its hash. An ASCII name is the same as before. A name with non-ASCII letters that is 63 characters or less but more than 63 bytes is now shortened too. A live database that holds the old name, the whole name or the name PostgreSQL cut gets no migration step: constraints are matched by what they say, not by name. Only a constraint a migration adds gets the new name.
- New exports: `ParameterLimitError` and `IdentifierTooLongError`.

### MySQL upserts read the row alias

The SQL text of a MySQL upsert changes; the rows it writes do not, and `.doUpdate(({ excluded }) => ...)` is unchanged. A test that compares the printed SQL has to expect the new text.

**Before**

```sql
INSERT INTO `users` (`name`) VALUES (?) ON DUPLICATE KEY UPDATE `name` = VALUES(`name`)
```

**After**

```sql
INSERT INTO `users` (`name`) VALUES (?) AS `new` ON DUPLICATE KEY UPDATE `name` = `new`.`name`
```

- The alias is `new_` when the table is called `new`.
- A stored column in the update is qualified with the table name.
- An `INSERT ... SELECT` whose update reads `excluded` selects from `(<source>) AS new (<target columns>)`; the source is printed unchanged. With no column list it keeps `VALUES(c)`.
- MariaDB keeps `VALUES(c)`.

### MySQL, SQLite and SQL Server types

**`timestamp()` and `timestamptz()` print `datetime(6)` on MySQL.** 0.5 printed `timestamp`, which MySQL limits to 1970 to 2038, converts through the session time zone and stores to the second. A `datetime(6)` column keeps microseconds, has no limit and stores what the driver wrote; sumak writes UTC, so a value is UTC whatever `time_zone` the session has. A default of `CURRENT_TIMESTAMP`, `NOW()`, `LOCALTIME` or `LOCALTIMESTAMP` on such a column prints with `(6)`, because MySQL refuses the bare form on `datetime(6)`.

- A live `timestamp` column against `timestamp()` is a type change: one `ALTER TABLE … MODIFY COLUMN … datetime(6)` per column, and `readLiveSchema` warns. MySQL converts the stored values through the session time zone when it changes the type, so run `SET time_zone = '+00:00'` in the same session first (the CLI and `applyMigration` do not).
- `introspect()` on MySQL reads `datetime(6)` as `timestamp()`; any other precision, and a `timestamp` column, become a `customType` (`datetime(3)`, `timestamp`) declared at the top of the file with `data: Date`.
- A JavaScript `Date` holds milliseconds: a `datetime(6)` value read through sumak has its microseconds cut to three digits.

**New factories.** `sumak/mysql` exports `tinyint({ unsigned })`, `mediumint({ unsigned })`, `decimal(precision, scale)` and `year()`; `sumak/sqlite` exports `blob()`; `sumak/mssql` exports `nvarchar(n | "max")`, `datetime2(p)` and `money()`. Each but `decimal` is refused on another dialect with `UnsupportedDialectFeatureError`; `decimal` prints on all four. `decimal`, `money` select as `string` (`decimal(10, 2)` is `"12.50"`), `datetime2` as `Date`, `blob` as `Uint8Array`, `tinyint`, `mediumint` and `year` as `number`. SQL Server and SQLite return `money` and `decimal` as a double, which is exact to 15 digits: a value with more throws.

- `introspect()` writes these factories where it wrote the nearest portable one: MySQL `tinyint` (not `tinyint(1)`, still `boolean()`) and `mediumint` were `integer()`, `decimal(p, s)` was `numeric(p, s)`; SQL Server `nvarchar(n)` was `varchar()`, `datetime2` was `timestamp()` and `money` was `numeric()`; SQLite `blob` was `bytea()`. Regenerate the schema file, or keep the old one: the diff against a live `tinyint` for `integer()` is a type change.
- `defineTable(name, columns, { strict, withoutRowid })` sets the SQLite table options: `) STRICT, WITHOUT ROWID`. The other dialects ignore them. A STRICT table allows only `INTEGER`, `REAL`, `TEXT`, `BLOB` and `ANY`, so there `boolean`, `smallint`, `integer` and `bigint` print `INTEGER`, `real` and `doublePrecision` print `REAL`, `bytea` and `blob` print `BLOB`, and every other type prints `TEXT`. `defineSchema()` throws `InvalidSchemaError` for WITHOUT ROWID with no primary key or with `serial()`, and for a `customType` whose SQLite type is not in that list in a STRICT table.
- A diff that would change `strict` or `withoutRowid` of an existing table throws `InvalidMigrationPlanError`: SQLite has no ALTER for them and sumak does not rebuild tables. `readLiveSchema` and `introspect()` read both from `pragma_table_list` (SQLite 3.37 and later; an older version reads as false).

### Enumerated text columns

**`text().oneOf(["a", "b"])` is a text column held to a list, on every dialect.** The type narrows to `"a" | "b"`. PostgreSQL, SQLite and SQL Server print a named `CONSTRAINT <table>_<column>_check CHECK (col IN ('a', 'b'))`; MySQL prints `ENUM('a','b')`. It works on `text`, `varchar` and `char`, and throws `InvalidSchemaError` for an empty list, a duplicate, a value with a NUL, or a column that already has `.check()`, `.array()` or a `namedEnum`. Values with a quote, a backslash or a percent sign are escaped for each dialect.

- **`enumType(...values)` is `text().oneOf(values)`.** 0.5 printed the type name `enum('a','b')` on every dialect, which only MySQL accepts; PostgreSQL, SQLite and SQL Server now get the CHECK. A table made by 0.5 on those databases was never created, so there is nothing to migrate there. On MySQL the DDL is unchanged.
- **A `namedEnum` column off PostgreSQL prints as `oneOf`.** 0.5 printed the type name (`"mood"`), which MySQL, SQLite and SQL Server do not have. PostgreSQL still gets `CREATE TYPE`; the other dialects create no type.
- Adding a value is `DROP CONSTRAINT` then `ADD CONSTRAINT` (`MODIFY COLUMN` on MySQL), and is not destructive: it needs no `allowDestructive`. Removing a value is the same pair and fails on the database when a row holds it. On SQLite `ALTER TABLE … ADD / DROP CONSTRAINT` needs 3.53.0; `applyMigration` and `runPlan` check `sqlite_version()` before the first statement and throw `InvalidMigrationPlanError` below it. `planMigration` has no connection, so it still plans the steps.
- MySQL outside strict mode stores `''` for a value that is not in the list instead of refusing it. sumak does not set `sql_mode`: run the server with `STRICT_TRANS_TABLES`.
- `introspect()` reads a MySQL `ENUM` as `text().oneOf([...])`, and a CHECK named `<table>_<column>_check` that holds a text column to a list of values (PostgreSQL and SQLite) as `oneOf`. A SQL Server CHECK stays a table `check("…")`.

### Migration plans

**Every step of a plan is one statement.** Adding, dropping or renaming several columns of one table was one step: on SQLite the driver refused it, and on PostgreSQL a rename next to another change was a syntax error. `plan.steps` and `plan.nodes` now hold one entry per statement, so a plan can have more steps than before; PostgreSQL and MySQL still batch everything but renames.

- A `bigint` default (`bigint().defaultTo(0n)`) and an object default of a JSON column were left out of the DDL without a message. They are printed now, so a live table made by an older version can plan a `SET DEFAULT`.
- `.defaultTo()` with a value that has no SQL form here, such as a `Date`, throws `InvalidSchemaError` when DDL is planned or printed: write it as `.defaultTo(sql\`...\`)`, or use `.$defaultFn()`.
- On MySQL the default of a `text` or `json` column prints in parentheses, `DEFAULT ('x')`, and changing it is a `MODIFY COLUMN`; MySQL refuses the other forms. Removing the default of a nullable column sets it to `NULL`: after `DROP DEFAULT`, MySQL refused an INSERT that did not name the column. A default that is an expression, such as `CURRENT_TIMESTAMP`, no longer plans the same step on every run.

### Indexes

**An index column takes an expression, an operator class, `NULLS FIRST | LAST`, `COLLATE` and a MySQL prefix length; an index takes `include` and `with`.** An option the dialect lacks throws `UnsupportedDialectFeatureError` (`index INCLUDE columns is not supported in mysql 8.4`) when the DDL is printed. Existing indexes are unchanged.

- `using` is checked per dialect: SQLite and SQL Server now throw `UnsupportedDialectFeatureError` (`index method (USING) is not supported in sqlite 3.45`) where 0.5 printed `USING <method>` and the database refused it. On MySQL it is `BTREE` or `HASH`, printed after the column list.
- A change to any column option, `include`, `using`, `with`, `unique` or `where` is `DROP INDEX` then `CREATE INDEX`; as before, dropping an index needs `allowDestructive`.
- `CreateIndexNode.expressions` is gone: an expression is the `expression` of an entry of `columns`. A hand-built node with `expressions` printed nothing for it in 0.5.
- `introspect()` on PostgreSQL returns an index column as a string, or as an object (`column` or `expression`, `direction`, `nulls`, `opclass`, `collate`) when it has an option or is an expression, plus `include` and `with`. 0.5 dropped expression columns from the list. An index whose columns it cannot read with certainty (operator class parameters) comes back as one `expression` entry and a line in `IntrospectedSchema.warnings`.

### Identity and application-side defaults

**Identity columns and `$defaultFn` / `$onUpdate` are new; these existing behaviours change.**

- `audit()` skips a column that the INSERT or UPDATE already sets. Before, it appended `created_at`, `updated_at`, `created_by` and `updated_by` again, and PostgreSQL refused the statement (`multiple assignments to same column`). A call that sets `updated_at` itself now keeps its value.
- A live PostgreSQL identity column used to be read as a plain `integer` column; it is now an identity column. A schema that declares it with `serial()` gave no step and now throws `InvalidMigrationPlanError`; one that declares it with `integer().primaryKey()` plans `DROP IDENTITY`, which needs `allowDestructive`: declare `generatedAlwaysAsIdentity()` or `generatedByDefaultAsIdentity()` instead. `introspect` writes them.
- A SQL Server `IDENTITY` with a seed or an increment other than 1, or on `smallint`, is introspected as `generatedAlwaysAsIdentity({ startWith, incrementBy })`, not `serial()`. `IDENTITY(1,1)` on `int` and `bigint` stays `serial()`.
- `overridingSystemValue()` now widens the row of the insert by the `generatedAlwaysAsIdentity()` columns of the table, so call it before `.values()`; a column that is not identity is unaffected. At runtime an identity-always column in an INSERT throws `GeneratedColumnError` unless `overridingSystemValue()` was called.
- `ColumnBuilder` has a sixth type parameter (`true` after `generatedAlwaysAsIdentity()`); code that names `ColumnBuilder<S, I, U, D, R>` is unchanged.
- `DDLNode` has a `reset_identity` node, `AlterColumnSet` has `add_identity`, `set_identity` and `drop_identity`, `DropSequenceNode` has `ownedByIdentity`, and `ColumnDefinitionNode` has `identity`. A `switch` over `DDLNode["type"]` that is exhaustive needs the new case.
- `IntrospectedColumn` has `identity`.

### Namespaces

**A table key with a dot needs its namespace in `schemas`.** `defineSchema({ tables: { "billing.invoices": ... } })` now throws `InvalidSchemaError` unless `schemas: ["billing"]` is given, and a key with two dots throws. DDL did not follow the key before: `CREATE TABLE "billing.invoices"` printed one identifier, and so did foreign keys. Now `generateDDL`, `diffSchemas`, `planMigration` and `readLiveSchema` print and read `"billing"."invoices"`, with `CREATE SCHEMA` first.

**Before**

```ts old
const schema = defineSchema({ tables: { "billing.invoices": { id: serial().primaryKey() } } })
```

**After**

```ts
import { defineSchema, sequence, serial } from "sumak"

const schema = defineSchema({
  schemas: ["billing"],
  sequences: { "billing.invoice_no": sequence({ start: 1000 }) },
  tables: { "billing.invoices": { id: serial().primaryKey() } },
})
```

- `sequence()` and `schemas` are new. `sequences` is PostgreSQL only; `schemas` is PostgreSQL and SQL Server. MySQL and SQLite throw `UnsupportedDialectFeatureError` for `schemas`, for `sequences` and for the DDL of a qualified key (queries on one still print).
- Dropping a sequence or a namespace is destructive: it needs `allowDestructive`.
- `renames.columns` keys a qualified table in full (`"billing.invoices.old_no": "new_no"`); a table does not move to another namespace in a rename.
- `readLiveSchema` reads the default namespace and the listed ones; table keys come back as `"billing.invoices"`. Enums, functions, triggers, row level security and policies of the listed namespaces are read and compared as well. The option `namespaces` overrides the list, and the CLI config takes `namespaces`. Reading a schema that lists namespaces throws on MySQL, SQLite and SQL Server.
- `introspectPg` and `introspect` take `schema` as a string or an array; the first entry is the default namespace. `IntrospectedSchema` gains `schemas` and `sequences`.
- A plugin option names a namespaced table by its key: `multiTenant({ tables: ["billing.invoices"] })`. The bare `"invoices"` is not that table and throws `InvalidConfigError`.
- In `.triggers()` and `.policies()` a qualified table is named by its key, `.on("billing.invoices")`; the builders of `sumak/ddl` take `.on("invoices", "billing")`. `rls` is keyed by the table key.

### Column types

**A column whose type has no name on the dialect throws when DDL is printed.** `customType({ dataType, codec })` makes a column factory for a type the built-in factories lack, and `$type<V>()` narrows a column's TypeScript type without touching the DDL. `dataType` is a string for every dialect or a record with a type name per dialect; a dialect the record lacks throws `UnsupportedDialectFeatureError` (`customType <name> is not supported in <dialect>`) in `generateDDL`, `diffSchemas` with a `dialect`, and `planMigration`. A query on such a column still compiles.

- `ColumnDef` gains `dialectTypes`; `ColumnDefinitionNode` and the `set_data_type` alter action carry it.
- A brand set with `$type` does not travel through `.references()`: write `$type<UserId>()` on the referencing column too.
- A type written as a string in a hand-built DDL builder (`addColumn("c", "money")`) is still printed as written; only a `customType` column is refused on a dialect it names no type for.

### PostgreSQL column types

**An unknown column type name no longer prints on every dialect.** `.array()` and the factories of `sumak/pg` (`vector`, `tsvector`, `inet`, `cidr`, `macaddr`, `citext`, `int4range`, `int8range`, `numrange`, `tsrange`, `tstzrange`, `daterange`, `geometry`) are PostgreSQL only: on MySQL, SQLite and SQL Server DDL, `diffSchemas` with a `dialect` and `planMigration` throw `UnsupportedDialectFeatureError` for them and for any type name that ends in `[]`. A hand-built `new ColumnBuilder("citext")` is refused the same way; other unknown names are still printed as written.

- `pgDriver` reads `timestamp[]`, `date[]` and `interval[]` as text (it already did for the scalars), so a raw query on such a column returns the PostgreSQL array text, not `Date` objects. A schema column of that type is decoded to `Date[]`.
- `readLiveSchema` reads an array with its declared dimensions (`integer[][]`), so a column declared `.array(2)` over a live `integer[]` is an `ALTER COLUMN … SET DATA TYPE integer[][]`.
- `generateSchemaCode` and `sumak introspect` emit `.array(n)` for an array column, import the PostgreSQL factories from `sumak/pg`, and write a PostgreSQL type with no factory as a `customType` declared at the top of the file; a type name it has no factory for was written as a call to a name that did not exist (`money()`). `IntrospectedColumn` gains `arrayDims`, `typeArgs` and `customType`.
- `validateDataType` accepts up to six `[]` suffixes; it accepted one.

### Roles and grants

**`roles` and `grants` are new, PostgreSQL only; no 0.5 program changes.** `role()` and `grant()` come from `sumak`. Two type-level changes can touch code that names the types:

- `Schema<T, V, F>` gains a fourth parameter `R` (the roles, default `any`); `PolicyContext<DB>` and `TypedPolicy<DB>` gain `R` as well. A schema that lists `roles` types a policy's `.to(...)` by them; one that does not takes any string, as before.
- `DDLNode` gains `create_role`, `alter_role`, `drop_role`, `grant` and `revoke`, `FEATURES` gains `ROLES`, and `SchemaObjects` gains `roles` and `grants`. `db.compile()` refuses the new nodes like every DDL node.

- Dropping a role is destructive and happens only in a plan between two schema values; the live reader and the CLI read only the roles a schema lists and never drop one.
- `introspect()` takes `roles` (PostgreSQL), `IntrospectedSchema` gains `roles` and `grants`, and `sumak introspect` takes `--roles a,b`.

## 0.4 to 0.5

0.5 gives every error a code, every name one entry, and every value the type its column declares. Run `tsc`, then your tests: the changes below that throw do so when the query is built or run, not at import time.

### Errors

**Every error has a stable `code`.** Every error sumak throws extends `SumakError` and has one `code`, such as `SUMAK_QUERY_ALL_ROWS`. `AbortError`, the migration errors and `CliError` are included. Switch on the code or the class, not on the message: many messages changed. The codes are listed in the [README](./README.md#error-model), and `SumakErrorCode` is their union. `SumakError`, `SecurityError` and `UnexpectedRowCountError` are abstract now: `instanceof` still works, `new` does not.

**Builders throw `InvalidArgumentError` where they threw `RangeError` or `TypeError`.** `limit(-1)` is one case.

**Before**

```ts old
try {
  db.selectFrom("users").select("id").limit(n)
} catch (e) {
  if (e instanceof RangeError) badRequest()
}
```

**After**

<!-- docs:setup
const n = 10
function badRequest(): void {}
-->

```ts
import { InvalidArgumentError } from "sumak"

try {
  db.selectFrom("users").select("id").limit(n)
} catch (e) {
  if (e instanceof InvalidArgumentError) badRequest()
}
```

`limit(-1)` throws `.limit() needs a non-negative integer, got -1` with the code `SUMAK_ARG_INVALID`.

**`.one()` throws `NotFoundError` or `TooManyRowsError`.** Both extend `UnexpectedRowCountError`, carry `rowCount` and the `sql`, and say what to do. `.one({ error })` throws what you return instead.

**Before**

```ts old
try {
  await db
    .selectFrom("users")
    .select("id")
    .where(({ users }) => users.id.eq(id))
    .one()
} catch (e) {
  if (e instanceof UnexpectedRowCountError) notFound() // "expected exactly one row, got 0"
}
```

**After**

<!-- docs:setup
const id = 1
function notFound(): void {}
-->

```ts
import { NotFoundError } from "sumak"

try {
  await db
    .selectFrom("users")
    .select("id")
    .where(({ users }) => users.id.eq(id))
    .one()
} catch (e) {
  if (e instanceof NotFoundError) notFound()
}

// or throw your own error:
await db
  .selectFrom("users")
  .select("id")
  .where(({ users }) => users.id.eq(id))
  .one({ error: () => new Error("no such user") })
```

Without `error`, an empty result throws `NotFoundError`: `.one() found 0 rows for: SELECT "id" FROM "users" WHERE ("id" = $1). Use .first() if the row may be missing.`, and more than one row throws `TooManyRowsError`. The message holds the statement text without parameter values.

**`sumak()` refuses an option it does not know.** 0.4 ignored it. It throws `InvalidConfigError` (`SUMAK_CONFIG_INVALID`) with the nearest known name when there is one. A removed option says what replaced it.

**Before**

```ts old
const db = sumak({ dialect: pgDialect(), schema, optimise: { rules: [myRule] } })
```

**After**

<!-- docs:setup
import { sumak } from "sumak"
import { pgDialect } from "sumak/pg"
-->

```ts
const db = sumak({ dialect: pgDialect(), schema, optimize: { rules: [myRule] } })
```

The first version throws `unknown option "optimise" (did you mean "optimize"?)`. `tables` throws `unknown option "tables": pass schema: defineSchema({ tables })`; `optimizeQueries` and `rules` throw a message that points to `optimize: { rules }`. The options are `dialect`, `schema`, `plugins`, `hooks`, `driver`, `onQuery`, `normalize` and `optimize`.

**Rows from a write without RETURNING.** `.many()`, `.one()` and `.first()` on an INSERT, UPDATE, DELETE or MERGE without `returning()` or `returningAll()` were already type errors. A caller that gets past the types (plain JavaScript, a cast) now gets `NoReturningError` (`SUMAK_QUERY_NO_RETURNING`) before anything is sent: `INSERT without RETURNING has no rows; use .exec()`. Use `.exec()`, or add `returning()`.

**Constructors changed.** This matters only if you construct these classes yourself.

| Class                          | 0.4                     | 0.5                               |
| ------------------------------ | ----------------------- | --------------------------------- |
| `EmptyQueryError`              | `(queryType, missing?)` | `(message, options?)`             |
| `MigrationRequiresDriverError` | `()`                    | `(operation)`                     |
| `CliError`                     | `(message, options?)`   | `(code, message, options?)`       |
| `AbortError`                   | extends `Error`         | extends `SumakError`, same `name` |

A table name that is not in scope throws `UnknownAliasError` where it threw a plain `Error`, and `SecurityError` is thrown as its subclass `UnsafeInputError`.

### Entries and names

Each name lives in one entry. `api/<entry>.api.md` lists every export of every entry and CI fails when it and the build differ; `bun run api` rewrites it.

| Name                                                                                                                                                                                                                     | 0.4                           | 0.5                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------- | ------------------------------------------------------------------------------------------------ |
| `DDLNode` (type)                                                                                                                                                                                                         | `sumak` and `sumak/ddl`       | `sumak/ddl` only                                                                                 |
| `SumakConfig` from `sumak/cli`                                                                                                                                                                                           | the CLI config type           | `CliConfig`. `SumakConfig` is the config of `sumak()`, from `sumak`                              |
| `ColumnBuilder`, `CheckDef`, `ExcludeDef`, `ExcludeElementDef`, `ForeignKeyDef`, `FunctionNames`, `IndexColumn`, `IndexDef`, `PrimaryKeyDef`, `TableConstraints`, `TableNames`, `TableOptions`, `UniqueDef`, `ViewNames` | `sumak/schema` only           | `sumak`                                                                                          |
| the `sumak/schema` entry                                                                                                                                                                                                 | stable                        | a deprecated re-export of `sumak`; removed in 0.6                                                |
| `Selectable`, `Insertable`, `Updateable`                                                                                                                                                                                 | the row types                 | deprecated aliases of `InferSelectModel`, `InferInsertModel`, `InferUpdateModel`; removed in 0.6 |
| `AnyColumn`, `ColumnName`, `FullSelectModel`, `QualifiedColumn`, `ResolveColumnType`, `SelectResult`, `TableName`                                                                                                        | in the internal schema barrel | removed (no entry exported them)                                                                 |

New names:

- `sumak`: the error classes `AllRowsError`, `ConflictingClausesError`, `ConnectionNotSupportedError`, `GeneratedColumnError`, `InternalError`, `InvalidArgumentError`, `InvalidConfigError`, `InvalidDdlError`, `InvalidNodeError`, `InvalidParameterError`, `InvalidQueryError`, `InvalidSchemaError`, `MissingCaslAstError`, `MissingContextError`, `NestedTransactionOptionsError`, `NoReturningError`, `NotFoundError`, `TooManyRowsError`, `TransactionRolledBackError`, `UnknownAliasError`, `UnknownColumnError`, `UnreachableNodeError` and `UnsafeInputError`; the types `SumakErrorCode` and `OneOptions`.
- `sumak/migrate`: `InvalidMigrationPlanError`.
- `sumak/cli`: `CliError`.

**Before**

```ts old
import type { DDLNode } from "sumak"
import { ColumnBuilder } from "sumak/schema"
```

**After**

```ts
import { ColumnBuilder } from "sumak"
import type { DDLNode } from "sumak/ddl"
```

### Type errors

**An ambiguous column names the tables that have it.** The refusals of the type system all use one `Problem<"…">` type; only the text of this one changed.

**Before**

```text
ambiguous column: name the table with a callback
```

**After**

```text
ambiguous column "id": users.id and posts.id; select it with a callback
```

### Rows and ids

**`.first()` and `.one()` bound the query.** A SELECT with no limit and no set operation is sent with `LIMIT 1` (`.first()`) or `LIMIT 2` (`.one()`); SQL Server prints `TOP 1` and `TOP 2`. An explicit `.limit()` is kept. `.toSQL()` is unchanged. What changes is the text the driver receives, so an `onQuery` listener, a statement log or a test that compares the sent SQL sees the limit, and `NotFoundError.sql`, `TooManyRowsError.sql` and the SQL in their messages carry it. `TooManyRowsError.rowCount` is at most 2.

**`ExecuteResult` has an optional `insertId`.** `.exec()` on an INSERT returns `{ affected, insertId }` on MySQL and SQLite; the member does not exist in the type on PostgreSQL and SQL Server, where `.returning()` is the way to read the id. A custom `Driver` may return `insertId` from `execute()`. `insertId` is set only for a plain INSERT (no `ON CONFLICT`, `ON DUPLICATE KEY`, `OR IGNORE` or `OR REPLACE`) that inserted a row.

**Before**

```ts old
const { affected } = await db.insertInto("users").values({ name: "Ada" }).exec()
const row = await db.insertInto("users").values({ name: "Ada" }).returning("id").one()
```

**After**

```ts norun
const { affected, insertId } = await mysqlDb.insertInto("users").values({ name: "Ada" }).exec()
```

### Values in and out

A column now has a codec that turns your value into what the driver binds and what the driver returns into your value. It is always on. Parameters are encoded before the check of what a parameter may be, and rows are decoded before `result:transform` hooks and result plugins run, so they see the decoded values.

**A parameter bound against a column is encoded by that column.** The column is known in `values()`, `set()`, an upsert, MERGE, and in a comparison (`eq`, `gt`, `between`, `in`, ...) of a column with a value, a placeholder or a plugin's tenant id. A value with no column behind it (`val()`, a `sql` template, a function argument) is encoded by its JavaScript type. `params` of a compiled query and of `onQuery` events show the encoded values.

| Value                  | PostgreSQL      | MySQL                         | SQLite                     | SQL Server                                                       |
| ---------------------- | --------------- | ----------------------------- | -------------------------- | ---------------------------------------------------------------- |
| `true`, `false`        | as is           | as is                         | `1`, `0` (it threw before) | as is                                                            |
| `Date`                 | ISO text in UTC | `YYYY-MM-DD HH:mm:ss.SSS` UTC | ISO text in UTC            | ISO text, no zone (`datetime2`); with the zone for `timestamptz` |
| `bigint` column        | decimal string  | decimal string                | decimal string             | decimal string                                                   |
| `json`, `jsonb` column | JSON text       | JSON text                     | JSON text                  | JSON text                                                        |

Before, node-postgres wrote a `Date` as local time with the process offset, mysql2 in the connection time zone, and better-sqlite3 and the `mssql` package (`DateTime`, 3.33 ms) did not take it as it was. A `Date` is UTC text on every database now. A string written to a `timestamp` or `timestamptz` column must be ISO-8601 with an offset (`2024-03-10T06:04:05+03:00`, or `Z`): one without is refused with `InvalidParameterError` (`SUMAK_PARAM_TYPE`), so the wall clock never depends on the process zone. A `date` column takes `"YYYY-MM-DD"` or a `Date` (its UTC day) and refuses anything else, with the column named in the message and no value in it. A string written to a JSON column is stored as a JSON string, so it reads back as the same string; before, it was sent as JSON text. Pass the value itself instead of `JSON.stringify(value)`, which is now encoded twice.

**Rows are decoded from the schema.** A column you select, with an alias or through a join, `select *`, `returning` and a derived table or CTE resolve to their schema column. A column the plan cannot resolve (an expression, a raw statement, `db.raw`, `executeCompiled`) is returned as the driver gave it. A value that cannot be decoded throws `ResultDecodeError` (`SUMAK_RESULT_DECODE`) with `table`, `column` and `codec`; the message has no value.

| Column                         | You get                                                                                                                    | Before                                                                                            |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `boolean()`                    | `boolean` on every database                                                                                                | `0` / `1` on MySQL and SQLite                                                                     |
| `timestamp()`, `timestamptz()` | `Date`, read as UTC. `infinity` throws                                                                                     | node-postgres read a `timestamp` as local time; SQLite returned text                              |
| `date()`                       | **`string`** `"YYYY-MM-DD"` (the type was `Date`)                                                                          | `Date` at local midnight on node-postgres, text on SQLite                                         |
| `time()`                       | `string` (SQL Server: `HH:mm:ss.SSS`)                                                                                      | a `Date` on SQL Server                                                                            |
| `bigint()`, `bigserial()`      | `bigint`, exact past 2^53                                                                                                  | a string on node-postgres and SQL Server, a number elsewhere (rounded past 2^53 on SQLite, MySQL) |
| `bigint({ mode: "number" })`   | `number`; `ResultDecodeError` outside ±2^53                                                                                | new                                                                                               |
| `numeric()`                    | `string`. SQLite and SQL Server return a double: it is formatted with the scale, and a value of more than 15 digits throws | a number on SQLite and SQL Server                                                                 |
| `numeric({ mode: "number" })`  | `number`                                                                                                                   | new                                                                                               |
| `json()`, `jsonb()`            | the parsed value. SQLite and SQL Server return text and sumak parses it; a driver that already parsed it is left alone     | text on SQLite and SQL Server                                                                     |
| `uuid()`                       | lower-case string (SQL Server returned upper case)                                                                         | upper case on SQL Server                                                                          |

`count()` is a number on every database (node-postgres returned the string `"3"`); `sum()` and `avg()` are numbers (node-postgres and mysql2 returned strings), `null` stays `null`; `min()`, `max()`, `coalesce()` and `nullif()` of a column decode like the column. The result of `jsonAgg`, `jsonBuildObject`, `toJson` and the `->` / `#>` operators is parsed on SQLite (and SQL Server, which has no `jsonAgg`); a text column that holds `[1]` stays a string. A `count()` or `sum()` beyond 2^53 throws `ResultDecodeError`.

**Adapters.** The decode step needs the drivers to hand over what the table above says, so the adapters set per-query options and a driver you wrote keeps working as it did:

- `sumak/drivers/pg` reads `timestamp`, `date` and `interval` as text for every query that goes through it, raw statements too (the other types keep the client's parsers, also a `types` you passed to the pool). A query of your own on a `timestamp` column now returns text.
- `sumak/drivers/mysql2` sends `timezone: "Z"` and `supportBigNumbers: true` with every query.
- `sumak/drivers/better-sqlite3` reads integers as `bigint` only for a statement whose result has a `bigint` column (`DriverCallOptions.hints.bigint`) and hands the small ones back as numbers.

**Other changes.**

- `date()` is typed `string` when read; writes still take `string | Date`. Replace `row.born.toISOString()` with `row.born`.
- A `bigint()` or `bigserial()` column is a `bigint` at run time, as its type always said: `id: 1n`, not `1`.
- A non-plain object (a `Map`, a class instance) written to a JSON column throws; a plain object, an array and a primitive are written as JSON text.
- New exports: `ResultDecodeError`, the type `Codec`; `ColumnDef.codec`; `DriverCallOptions.hints`.
- A result plugin (a plugin with `transformResult`) must declare `perRow: true` to run on `.stream()`; one without it makes `.stream()` throw `InvalidConfigError` when called. `camelCase`, `dataMasking` and `subjectType` declare it. Add `perRow: true` to a custom plugin whose `transformResult` changes each row on its own.
- `dataMasking` masks by the schema column a value comes from: `select({ contact: users.email })` is masked like `email`, as are joins, derived tables, CTEs, `select *` and `returning`. `min`, `max`, `coalesce`, `nullif`, `case` and `cast` of a masked column are masked; `count()` and comparisons are left alone; `concat`, `lower`, `jsonAgg`, `jsonBuildObject`, an `sql` template that reads the column and the like throw `RawResultNotScopedError` (`SUMAK_RESULT_NOT_SCOPED`) naming the output and the column; before, they came back unmasked.
- `dataMasking` on `db.raw` rows throws `RawResultNotScopedError` when none of the configured columns is among the columns (before, such rows came back unmasked); `dataMasking({ rules, raw: "byName" })` masks the configured names and returns the rest. New: `RawResultNotScopedError`, `DataMaskingConfig.raw`, `ResultContext.raw` and `ResultContext.outputSources`, `SumakPlugin.perRow` and `SumakPlugin.needsOutputSources`.
- `.stream()` is no longer an async generator: a missing driver or a plugin without `perRow` throws when it is called, not at the first `for await` step. The buffered fallback (a driver without `stream()`) checks `signal.aborted` between rows.
- The `pg` adapter takes a client or pool whose `query` accepts a `types` option (`node-postgres` does). A mock that does not read it is unaffected.

**SQL Server parameters are typed.** The printer fills `CompiledQuery.paramTypes` (the type `ParamType`) for a value compared with, or written to, a `varchar(n)`, `char(n)`, `timestamp`, `bigint`/`bigserial` or `numeric(p, s)` column (up to 15 digits). It is parallel to `params`, `undefined` where the column is not known, and absent on the other dialects and when nothing is typed, so a test that compares a whole compiled SQL Server query with `toEqual({ sql, params })` now sees the extra key. `mssqlDriver(pool, { types })` takes the `mssql` module and binds those parameters as `VarChar(n)`, `Char(n)`, `DateTime2`, `BigInt` and `Decimal(p, s)`; a text value that is not ASCII is bound as `NVarChar(n)` / `NChar(n)` so nothing is lost on an `nvarchar` column. A `datetime2` now keeps its milliseconds; an untyped `Date` is a `DateTime`, rounded to 3.33 ms. Without `types` every parameter is bound untyped as before, except that a `Uint8Array` is wrapped in a `Buffer` (the package bound it as `NVarChar`). `DriverCallOptions.paramTypes` carries the types to a driver you wrote.

### 0.5.1: plugins and tables whose key names a schema

**Update if a table key holds a schema, such as `"billing.invoices"`, and a plugin lists it.** Up to 0.5.0 `multiTenant`, `caslAuthz`, `softDelete`, `audit`, `optimisticLock`, `defaults`, `validators`, `normalizeStrings` and `subjectType` compared only the last part of the name, so the plugin did nothing on such a table: reads and writes were not filtered by tenant, ability or `deleted_at`. Tables with a plain key were not affected.

- A plugin now matches exactly the key it lists. `tables: ["invoices"]` also matched `"billing.invoices"` by accident; when the schema has both, list both.
- The `table` that hooks and `result:transform` get is the key, `"billing.invoices"`, not `"invoices"`.
- A plain key that `withSchema` qualifies still matches.

## 0.3 to 0.4

0.4 fixes SQL that was wrong, rows that were wrong, row-scope bypasses and transactions. Most breaking changes turn something that printed the wrong SQL, or ran against the wrong rows, into an error. Run `tsc`, then run your tests and your migrations once: the changes below that throw do so at compile time of the query, not at import time.

### Queries and printing

**Parameters are plain values.** A parameter is `null`, a boolean, a finite number, a bigint, a string, a valid `Date` or a `Uint8Array`. An object, an array or a query used to reach the driver, and older mysql2 versions expand an object into SQL text.

**Before**

```ts old
db.selectFrom("users")
  .select("id")
  .where(({ users }) => sql<boolean>`${users.meta} = ${{ plan: "pro" }}`)
```

**After**

```ts
import { sql } from "sumak"

db.selectFrom("users")
  .select("id")
  .where(({ users }) => sql<boolean>`${users.meta} = ${sql.json({ plan: "pro" })}`)
```

An array parameter on PostgreSQL is `sql.array([1, 2, 3])`; the arguments of array functions are wrapped for you. A query passed as a value throws and points to `scalar()`. An object written to a json column is bound as JSON text.

**`values()`, `set()`, DO UPDATE and MERGE refuse columns.** A column the schema lacks and a generated column throw. Remove it from the call.

**`limit()`, `offset()` and window frame offsets** take only non-negative safe integers and throw `RangeError` otherwise. Validate user input before it reaches them.

**`cursor()` owns the ordering.** It throws after `orderBy()`: put the ordering in `cursor()`. A `before` page runs in reverse order and its rows come back in `after` order.

**`forSystemTime()` on a derived table throws.**

**`CROSS JOIN` with an ON condition throws.** Use `innerJoin(table, on)`.

**Set operations keep your grouping.** `a.union(b).intersect(c)` used to print `a UNION b INTERSECT c`, which every database reads as `a UNION (b INTERSECT c)`. It now prints `(a UNION b) INTERSECT c`; SQLite, which refuses parenthesised operands, gets a derived table. This changes the rows the query returns when it was built from a chain of different operators. Four more changes:

- `SelectNode.setOp` is `{ op, query, left? }` and left-deep. A hand-built or plugin-built AST that nested a chain through `query.setOp` now means something else.
- `intersectAll` and `exceptAll` are typed and checked for PostgreSQL and MySQL only.
- An operand with its own WITH prints valid SQL: its CTEs move into the leading WITH. Two operands that define one name differently, or a moved name that would hide a table another operand reads, throw.
- SQL Server refuses an operand that has ORDER BY and no TOP or OFFSET.

**Grouping follows each database.** ROLLUP, CUBE and GROUPING SETS are not on SQLite: `groupingSets`, `cube` and `rollup` throw there, and `sumak/sqlite` no longer exports `cube` and `rollup`. On MySQL `rollup` prints `WITH ROLLUP` as the only GROUP BY item. `grouping(...)` is new on PostgreSQL, MySQL and SQL Server.

**MySQL and SQLite statements.**

- A MySQL UPDATE with a join qualifies its SET columns, and `orderBy` or `limit` on it throws.
- `insertInto(...).with(...).values(...)` throws on MySQL. Use `fromSelect`:

**Before**

```ts old
mysqlDb.insertInto("posts").with("recent", recent).values({ userId: 1, title: "a" })
```

**After**

```ts
mysqlDb.insertInto("posts").fromSelect(
  ["userId", "title"],
  mysqlDb.selectFrom("users").select(({ users }) => ({ userId: users.id, title: users.name })),
)
```

**Literals and JSON keys.**

- A backslash in a string literal is doubled only on MySQL. PostgreSQL, SQLite and SQL Server keep it as written, so a literal that was escaped by hand for them prints differently.
- SQL Server literals carry `N`, so non-ASCII text survives. A NUL character throws.
- JSON object keys are quoted as JSONPath members on MySQL and SQLite: `.text("a.b")` reads the key `a.b`. It used to read the nested path `a` then `b`.

**SQL Server.** A boolean predicate in value position prints as `CASE WHEN … END`, `where(or())` prints `(1=0)`, MERGE ends with `;`, and ANY or ALL over a subquery is allowed. `anyOf` and `allOf` are exported from `sumak/mssql` and `sumak/mysql`.

### Pipeline and plugins

**`optimizeQueries` and `rules` became `optimize: { rules }`, and there are no built-in rules.** Predicate pushdown, subquery flattening and WHERE-true removal can change results, so they are gone from the default pipeline. Rules you wrote run before the plugins.

**Before**

```ts old
const db = sumak({ dialect: pgDialect(), schema, optimizeQueries: false, rules: [myRule] })
```

**After**

```ts
import { sumak } from "sumak"
import { pgDialect } from "sumak/pg"

const db = sumak({ dialect: pgDialect(), schema, optimize: { rules: [myRule] } })
```

`normalize` keeps its three exact passes. The `deduplicatePredicates` and `simplifyNegation` options are gone, and two predicates that differ only in their parameters are both kept.

**The order changed.** Before-hooks run first, then your rules, the plugins, normalisation, the all-rows check, the printer and the after-hooks. A before-hook no longer sees a predicate a plugin adds, and a hook can no longer remove one. If a hook read plugin predicates, move it to `query:after`, which gets the final node.

**UPDATE and DELETE need a real WHERE.** The check moved from `build()` to after the plugins. A statement whose own WHERE filters nothing needs `.allRows()`, and so do `softDelete()` and `restore()`. A predicate a plugin added does not count, so `multiTenant` does not turn a missing WHERE into "every row of the tenant".

**Before**

```ts old
db.update("users")
  .set({ active: false })
  .where(sql`true`)
```

**After**

```ts
db.update("users").set({ active: false }).allRows()
```

**`multiTenant`.**

- A missing tenant id throws `RowScopeError`. `tenantId: () => undefined` (or `null`) used to be bound as given.
- A function `tenantId` is read on every call, also by a compiled query. A static value is bound when the instance is built.
- Assigning the tenant column in an upsert's update or a MERGE update throws `RowScopeError`. Writing it in an INSERT or MERGE insert still has to be the current id.

**`caslAuthz`.**

- Rules follow CASL's priority: a `cannot` removes rows only from the `can` rules defined before it. The SQL for a `can` / `cannot` mix changes shape.
- An ability with only `cannot` rules selects nothing: it throws `ForbiddenByCaslError`, or with `onForbidden: "empty"` returns no rows.
- `INSERT OR REPLACE` into a mapped table throws.
- On MySQL an upsert that assigns a column the update rule reads throws, unless that assignment comes last.
- `ability()` returning nothing throws `RowScopeError`. A function `ability` is called while the query compiles, so a compiled query on that instance compiles again at every call.

**`softDelete` filters every position.** It used to filter the FROM table and INNER joins. It now also filters LEFT, RIGHT and FULL joins, `UPDATE … FROM`, `DELETE … USING` and MERGE. A row that is soft-deleted no longer appears through a join:

**Before**

```sql
SELECT "title" FROM "posts" LEFT JOIN "users" ON ("users"."id" = "posts"."authorId")
```

**After**

```sql
SELECT "title" FROM "posts" LEFT JOIN "users" ON (("users"."id" = "posts"."authorId") AND ("users"."deleted_at" IS NULL))
```

`.includeDeleted()` leaves the whole statement unfiltered.

### Drivers and transactions

**A driver says how it holds connections.** `db.transaction()` on a driver that is pooled and has no `transaction()` is refused: BEGIN, your statements and COMMIT could run on different connections. A hand-written driver declares `connection: "single"` (one client) or implements `transaction()` (a pool). The drivers in `sumak/drivers/*` already do.

**Before**

```ts old
const driver: Driver = {
  query: (sql, params) => pool.query(sql, [...params]).then((r) => r.rows),
  execute: (sql, params) =>
    pool.query(sql, [...params]).then((r) => ({ affected: r.rowCount ?? 0 })),
}
```

**After**

<!-- docs:setup
import { Client } from "pg"

const client = new Client()
-->

```ts
import type { Driver } from "sumak"

const driver: Driver = {
  connection: "single",
  capabilities: {
    dialect: "pg",
    transactions: "interactive",
    savepoints: true,
    isolation: ["READ COMMITTED", "REPEATABLE READ", "SERIALIZABLE"],
    stream: false,
    cancel: "none",
    namedStatements: false,
    settings: false,
    copy: false,
  },
  query: (sql, params) => client.query(sql, [...params]).then((r) => r.rows),
  execute: (sql, params) =>
    client.query(sql, [...params]).then((r) => ({ affected: r.rowCount ?? 0 })),
}
```

For a pool, implement `transaction(fn, options)`; see [Executing Queries](./README.md#executing-queries-driver).

**Transaction options reach the driver.** `db.transaction(fn, { isolation, readOnly, … })` dropped its options on every shipped driver. They are now applied, or the call throws before anything is sent: an option the dialect cannot honour (`isolation` on SQLite, `deferrable` outside PostgreSQL) is an error you did not get before.

**A nested `transaction()` is a savepoint.** It used to send a second BEGIN, so on PostgreSQL the inner COMMIT committed the outer work. It takes no options.

**Before**

```ts old
await db.transaction(async (trx) => {
  await trx.transaction(async (inner) => {
    await inner.insertInto("logs").values({ message: "a" }).exec() // the inner COMMIT ended the outer transaction
  })
})
```

**After**

```ts
await db.transaction(async (trx) => {
  await trx.transaction(async (inner) => {
    await inner.insertInto("logs").values({ message: "a" }).exec() // a savepoint
  })
})
```

**Use the callback's instance.** A handle used after its transaction ended throws `TransactionClosedError`. On a single-connection driver, awaiting the outer `db` inside the callback waits for the transaction to end, so it never returns:

**Before**

```ts old
await db.transaction(async (trx) => {
  await db.insertInto("logs").values({ message: "a" }).exec()
})
```

**After**

```ts
await db.transaction(async (trx) => {
  await trx.insertInto("logs").values({ message: "a" }).exec()
})
```

**Smaller changes.**

- SQLite transactions begin with `BEGIN IMMEDIATE`. Set `locking: "DEFERRED"` to get the old behaviour.
- A PostgreSQL COMMIT that the server answers with ROLLBACK rejects. A failed COMMIT or ROLLBACK discards the connection, and your error is the one you get.
- `captureTransactions` and the `*DriverOptions` types are gone. `Mysql2Connection` needs `destroy()`.
- `Dialect.transactionalDdl` is a new required member. A hand-written dialect sets it.
- `db.connection(fn)` is new: one connection for the callback, without a transaction.

### Migrations and the CLI

**CLI flags are declared per command.** A boolean flag never takes the next token, so `sumak migrate --allow-destructive plan` runs `plan`. It used to read `plan` as the flag's value and run `up`. An unknown flag, a flag of another command, and `--out` or `--config` without a value exit 1; `--allow-destructive yes` reads `yes` as a positional. Fix the scripts that passed a flag a command does not have.

**A migration plan is ordered, compared and reported.**

- DROP TABLE runs after the foreign keys that depend on it are dropped.
- A named constraint is compared by its body. A changed CHECK or foreign key now produces a step, and a changed named constraint or a narrowed column type needs `allowDestructive`.
- A rename entry that matches nothing throws `MigrationRenameError`.
- ADD COLUMN NOT NULL without a default needs a `backfill`:

**Before**

```ts old
diffSchemas(before, after)
```

**After**

<!-- docs:setup
import { defineSchema, serial, text } from "sumak"

const before = defineSchema({ tables: { users: { id: serial().primaryKey() } } })
const after = defineSchema({
  tables: { users: { id: serial().primaryKey(), nickname: text().notNull() } },
})
-->

```ts
import { sql } from "sumak"
import { diffSchemas } from "sumak/migrate"

diffSchemas(before, after, { backfill: { "users.nickname": sql`''` } })
```

- A failed step throws `MigrationStepError`, which names the steps that ran; the driver error is its `cause`.
- COMMENT steps are printed only where the dialect stores comments.
- `isDestructive` is one function for the diff, the runner and the CLI; `migrate plan` marks destructive statements with `-- destructive`.
- Generated schema code escapes every catalog name.

**Transactions around a migration follow the dialect.** MySQL is never wrapped in BEGIN, and `transaction` defaults to what the dialect supports. `transaction: true` on MySQL throws before anything runs. On SQLite, `transaction: false` (`--no-transaction`) also needs `lock: false` (`--no-lock`). The migration lock is held on the connection that runs the migration, so it serialises deploys and cannot leak. A driver without `pin()` that is not `connection: "single"` needs `lock: false`.

## 0.2 to 0.3

This part covers every breaking change between 0.2.x and 0.3. Code marked **Before** is 0.2.x. Code marked **After** compiles against 0.3.

Order of work that usually works: [setup](#setup), [select](#select), [write](#write), [functions](#functions), [DDL and migrations](#ddl-and-migrations), [plugins](#plugins), [types](#types). Run `tsc` after each step; most breaks are type errors with a message that names the new form.

### Setup

#### The schema is `defineSchema(...)`, and `tables` is gone

**Before**

```ts old
import { sumak, pgDialect, serial, text } from "sumak"

const db = sumak({
  dialect: pgDialect(),
  tables: {
    users: { id: serial().primaryKey(), name: text().notNull() },
  },
})
```

**After**

```ts
import { defineSchema, serial, sumak, text } from "sumak"
import { pgDialect } from "sumak/pg"

const schema = defineSchema({
  tables: {
    users: { id: serial().primaryKey(), name: text().notNull() },
  },
})

const accounts = sumak({ dialect: pgDialect(), schema })
```

The same schema value feeds `sumak()`, the migration functions and the CLI.

#### Dialects and their functions move to their own entry

`pgDialect`, `mysqlDialect`, `sqliteDialect` and `mssqlDialect` are no longer exported from `"sumak"`. Import them from `"sumak/pg"`, `"sumak/mysql"`, `"sumak/sqlite"` and `"sumak/mssql"`. Each of these entries also exports the SQL functions that exist on that database, so a function a database lacks is an import error, not a runtime failure.

**After**

```ts
import { sumak } from "sumak"
import { mysqlDialect } from "sumak/mysql"

const mysqlShop = sumak({ dialect: mysqlDialect(), schema })
```

#### Other entries

| 0.2.x import                                                                  | 0.3                                                                     |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `diffSchemas`, `planMigration`, `applyMigration`, `runPlan`, `readLiveSchema` | `"sumak/migrate"`                                                       |
| `introspect`, `generateSchemaCode`, `introspectPg` and the others             | `"sumak/introspect"`                                                    |
| DDL builders (`createFunction`, `createTrigger`, `createPolicy`, `arg`, …)    | `"sumak/ddl"`                                                           |
| `db.schema`, `db.compileDDL(node)`, `db.generateDDL()`                        | `ddl(db)`, `compileDDL(db, node)`, `generateDDL(db)` from `"sumak/ddl"` |
| `defineConfig`                                                                | `"sumak/cli"`                                                           |

#### Removed from the instance

- `compile(printer)` on builders and `db.printer()` are gone. `.toSQL()` is the one way to SQL.
- `ScopedSumak` is gone. `db.withSchema(name)` and `db.use(...plugins)` return a new `Sumak`.
- `new Sumak(...)` with positional arguments is gone. Use `sumak({ ... })`.
- `db.compile(node)` takes query and transaction-control nodes only. DDL nodes go through `compileDDL(db, node)`.

### Select

#### Callbacks get the scope: a map of alias to row

In 0.2.x a single-table callback got that table's columns, and a join callback got the tables by name. Now every callback gets the tables by name, also when there is one.

**Before**

```ts old
db.selectFrom("users")
  .select("id", "name")
  .where(({ age }) => age.gte(18))
  .toSQL()
```

**After**

```ts
db.selectFrom("users")
  .select("id", "name")
  .where(({ users }) => users.age.gte(18))
  .toSQL()
// SELECT "id", "name" FROM "users" WHERE ("age" >= $1)
// params: [18]
```

An alias is the key: `selectFrom("users", "u")` gives `({ u }) => u.age`.

#### Output rows hold what you selected

The row type starts empty and holds only the selected columns. `select("id")` needs a name that is unique in scope, and `selectAll()` over colliding column names is a type error. Pick one with the callback form: `select(({ users, posts }) => ({ userId: users.id, postId: posts.id }))`.

The null-extended side of an outer join is nullable in the type: after `leftJoin("posts", ...)` the `posts` columns are `T | null`.

#### Joins

**Before**

```ts old
db.selectFrom("users")
  .leftJoin("posts", ({ users, posts }) => users.id.eq(posts.userId))
  .select("id", "title")
```

**After**

```ts
db.selectFrom("users")
  .leftJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
  .select(({ users, posts }) => ({ name: users.name, title: posts.title }))
  .toSQL()
// SELECT "users"."name" AS "name", "posts"."title" AS "title" FROM "users" LEFT JOIN "posts" ON ("posts"."userId" = "users"."id")
```

#### Conditions are methods of one `Expression`

There is one `Expression<T>` class. `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `like`, `in`, `isNull`, `between`, `distinctFrom`, `cast`, `add`, `sub`, `mul`, `div`, `mod`, `neg`, `and`, `or`, `not`, `at`, `text`, `asc`, `desc`, `as` are methods on it. `and(...)`, `or(...)`, `not(x)`, `exists(q)` and `notExists(q)` are exported from `"sumak"`.

- `.eq(null)` is a type error and a runtime `TypeError`. Use `.isNull()`.
- `where`, `orWhere` and `having` take one callback. The three-argument `.where("col", "=", val)` form of 0.2.x is gone.
- `.nullable()` is gone from columns (see [Types](#types)).

**Before**

```ts old
import { op, val, subqueryExpr, cast } from "sumak"

db.selectFrom("users").where(({ age }) => op.add(age, val(1)).gt(18))
db.selectFrom("users").select({ n: subqueryExpr(sub) })
```

**After**

```ts
import { scalar } from "sumak"

db.selectFrom("users")
  .select(({ users }) => ({
    next: users.age.add(1),
    posts: scalar(
      db
        .selectFrom("posts")
        .select(({ posts }) => ({ n: posts.id }))
        .limit(1),
    ),
  }))
  .where(({ users }) => users.age.add(1).gt(18))
  .toSQL()
// SELECT ("age" + $1) AS "next", (SELECT "id" AS "n" FROM "posts" LIMIT $2) AS "posts" FROM "users" WHERE (("age" + $3) > $4)
// params: [1,1,1,18]
```

#### Window functions, aggregates and the old namespaces

The `win`, `str`, `num`, `arr`, `ast` and `op` namespaces are gone. Functions are flat exports of the dialect entry; see the [function name table](#function-names).

**Before**

```ts old
import { over, win, count, filter } from "sumak"

db.selectFrom("posts").select({
  rn: over(win.rowNumber(), (w) => w.partitionBy("userId").orderBy("views", "DESC")),
  adults: filter(count(), col.age.gte(18)),
})
```

**After**

```ts
import { count, rowNumber } from "sumak/pg"

db.selectFrom("posts")
  .select(({ posts }) => ({
    rn: rowNumber().over({ partitionBy: [posts.userId], orderBy: [posts.views.desc()] }),
    published: count().filter(posts.published.eq(true)),
  }))
  .toSQL()
// SELECT ROW_NUMBER() OVER (PARTITION BY "userId" ORDER BY "views" DESC) AS "rn", COUNT(*) FILTER (WHERE ("published" = $1)) AS "published" FROM "posts"
// params: [true]
```

#### Other select changes

- `orderBy("col")` and `orderBy("col", "DESC")` still work for a column name that is unique in scope; for anything else use the callback: `orderBy(({ users }) => users.age.desc().nullsLast())`.
- `valuesClause(rows, alias)` is `db.values(alias, rows)`.
- `graphTable` and `selectFromGraph` are `db.graphTable(name)`.
- `ExplainBuilder` is `.explain()` on a builder.
- `compileQuery()` is `.toCompiled<P>()` on a builder; for a query compiled elsewhere use `db.prepared(query)` or `trx.prepared(query)` in a transaction.
- Dialect-gated forms: `FULL JOIN` on MySQL, `lock()` on SQLite and `distinctOn` outside PostgreSQL throw `UnsupportedDialectFeatureError` when compiled.

### Write

#### INSERT, UPDATE, DELETE and MERGE

Insert and update take plain values, and the types follow the schema: a column is optional on insert when it is nullable or has `defaultTo`; `generatedAlwaysAs` columns cannot be written.

**Before**

```ts old
db.update("users")
  .set({ active: false })
  .where(({ id }) => id.eq(1))
db.deleteFrom("users")
```

**After**

```ts
db.update("users")
  .set({ active: false })
  .where(({ users }) => users.id.eq(1))
  .toSQL()
// UPDATE "users" SET "active" = $1 WHERE ("id" = $2)
// params: [false,1]

db.deleteFrom("users").allRows().toSQL()
// DELETE FROM "users"
```

UPDATE and DELETE need `.where(...)` or `.allRows()`; a statement that has neither does not build.

#### Upsert

**Before**

```ts old
db.insertInto("users")
  .values({ name: "Alice", email: "a@x" })
  .onConflict({ columns: ["email"], do: { update: { name: excluded("name") } } })
```

**After**

```ts
db.insertInto("users")
  .values({ name: "Alice", email: "a@example.com" })
  .onConflict(["email"])
  .doUpdate(({ excluded }) => ({ name: excluded.name }))
  .toSQL()
// INSERT INTO "users" ("name", "email") VALUES ($1, $2) ON CONFLICT ("email") DO UPDATE SET "name" = "excluded"."name"
// params: ["Alice","a@example.com"]
```

One method serves PostgreSQL and SQLite (`ON CONFLICT`) and MySQL (`ON DUPLICATE KEY UPDATE`). It does not compile on SQL Server (use `mergeInto`). `mergeInto` exists on PostgreSQL and SQL Server only, and `returning` only on PostgreSQL, SQLite and SQL Server (as `OUTPUT`). The compiler tells you which statement the dialect lacks.

#### Executing

`.many()`, `.one()`, `.first()`, `.exec()` and `.stream()` are unchanged in meaning. `db.transaction(async (trx) => ...)` gives the same typed object bound to the connection.

### Functions

#### One flat export per function

Every function is exported by name from the dialect entry. Some changed shape.

<a id="function-names"></a>

| 0.2.x                                                                              | 0.3                                                                               |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `win.rowNumber`, `win.rank`, `win.denseRank`, `win.lag`, `win.lead`, `win.ntile` … | `rowNumber`, `rank`, `denseRank`, `lag`, `lead`, `ntile` …                        |
| `over(fn, (w) => w.partitionBy(a).orderBy(b))`                                     | `fn.over({ partitionBy: [a], orderBy: [b] })`                                     |
| `over(fn, "name")` and `.window(name, spec)`                                       | `fn.over("name")` and `.window(name, spec)`                                       |
| `filter(agg, cond)`                                                                | `agg.filter(cond)`                                                                |
| `aggOrderBy(agg, ...)`, `withinGroup(agg, ...)`                                    | `agg.orderBy(...)`, `agg.withinGroup(...)`                                        |
| `countDistinct(x)`, `sumDistinct(x)`, `avgDistinct(x)`                             | `count(x, { distinct: true })`, `sum(x, { distinct: true })` …                    |
| `str.upper`, `str.lower`, `str.concat` …                                           | `upper`, `lower`, `concat` …                                                      |
| `num.abs`, `num.round` …                                                           | `abs`, `round` …                                                                  |
| `arr.contains`, `arr.containedBy`, `arr.overlaps`                                  | `arrayContains`, `arrayContainedBy`, `arrayOverlaps`                              |
| `arr.append`, `arr.prepend`, `arr.cat`, `arr.length`                               | `arrayAppend`, `arrayPrepend`, `arrayCat`, `arrayLength`                          |
| `arr.position`, `arr.positions`, `arr.remove`, `arr.replace`, `arr.toString`       | `arrayPosition`, `arrayPositions`, `arrayRemove`, `arrayReplace`, `arrayToString` |
| `arr.unnest`                                                                       | `unnest`                                                                          |
| `arr.any`, `arr.some`, `arr.all`                                                   | `anyOf`, `allOf`                                                                  |
| `arr.literal(...)`, `arrayLiteral(...)`                                            | `array([...])`                                                                    |
| `op.add`, `op.sub`, `op.mul`, `op.div`, `op.mod`, `op.neg`                         | `.add`, `.sub`, `.mul`, `.div`, `.mod`, `.neg` on an expression                   |
| `cast(x, "type")`                                                                  | `x.cast("type")`                                                                  |
| `isJson(x)`                                                                        | `x.isJson()`                                                                      |
| `col`, `jsonCol`, `JsonOptic` and JSON path helpers                                | `x.at(key)` (`->`) and `x.text(key)` (`->>`)                                      |
| `subqueryExpr(q)`                                                                  | `scalar(q)`                                                                       |
| `excluded("x")`                                                                    | the `excluded` key of the `doUpdate` callback                                     |
| `unsafeRawExpr(text)`                                                              | `sql.unsafe(text)`                                                                |
| `valuesClause`                                                                     | `db.values(alias, rows)`                                                          |
| `compileQuery`                                                                     | `.toCompiled<P>()`                                                                |

#### Functions a database does not have

The old namespaces printed something for every dialect, or threw at compile time. Now a function a database lacks is not exported from its entry. For example, `arrayAgg`, `jsonAgg`, `dateTrunc` and the array functions are only in `"sumak/pg"`; `stringAgg` is in `"sumak/pg"` and `"sumak/mssql"`; `bitXor` is only in `"sumak/mysql"`. A call that reaches a dialect the type system cannot see (a generic dialect parameter) throws `UnsupportedDialectFeatureError`. `FEATURES`, `supportsFeature`, `assertFeature` and `dialectsForFeature` expose the matrix.

#### Results that changed in 0.2.3

- `length(x)` counts characters on every database. MySQL prints `CHAR_LENGTH`, SQL Server `LEN` (which ignores trailing spaces).
- `stddev` and `variance` are the sample forms on every database.

#### `now()` and friends

`now()` is exported by `"sumak/pg"` and `"sumak/mysql"`. On SQLite and SQL Server use `currentTimestamp()`.

### DDL and migrations

#### DDL leaves the instance

The schema builder is no longer a property of `db`. Import it from `"sumak/ddl"`.

**Before**

```ts old
db.compileDDL(
  db.schema
    .createTable("t")
    .addColumn("id", "serial", (c) => c.primaryKey())
    .build(),
)
db.generateDDL()
```

**After**

```ts
import { compileDDL, ddl, generateDDL } from "sumak/ddl"

compileDDL(
  db,
  ddl(db)
    .createTable("t")
    .addColumn("id", "serial", (c) => c.primaryKey())
    .build(),
)
// CREATE TABLE "t" ("id" serial PRIMARY KEY)

generateDDL(db)
```

#### Columns are nullable by default

A column is nullable unless it has `.notNull()` or `.primaryKey()`. In 0.2.x `integer()` was typed `number` while its DDL had no `NOT NULL`, so the type and the database disagreed. Now `integer()` reads as `number | null` and may be left out on insert, and `NOT NULL` is printed exactly when the column is `notNull` or a primary key. `.nullable()` is removed: it is the default.

Types that were `number` for a column without `.notNull()` become `number | null`. Add `.notNull()` to the columns that are never null in the database, and the old types come back.

#### `serial()` is no longer a primary key

`serial()` and `bigserial()` mean "auto-increment" only. Add `.primaryKey()` where you want the key.

**Before**

```ts old
tables: {
  users: {
    id: serial()
  }
} // PRIMARY KEY implied
```

**After**

```ts
import { defineSchema, serial } from "sumak"

defineSchema({ tables: { users: { id: serial().primaryKey() } } })
```

In 0.2.x `serial()` implied `PRIMARY KEY` and `bigserial()` did not. Both now print the key only when you add `.primaryKey()`, so add it to every `serial()` column that was the key: without it the next diff plans to drop the key. An auto-increment column that is not a key throws on SQLite (it needs an `INTEGER PRIMARY KEY`) and on MySQL (it needs an index: `.primaryKey()` or `.unique()`).

#### MySQL: serial type and real foreign keys

- `serial()` prints `int AUTO_INCREMENT` and `bigserial()` prints `bigint AUTO_INCREMENT`. 0.2.x printed `bigint unsigned` for both. A referencing column is a plain `integer()` or `bigint()`.
- A column-level `.references("t", "c")` now creates a named `FOREIGN KEY` (`<table>_<column>_fkey`). 0.2.x ignored it on MySQL, so a MySQL database built by sumak 0.2.x has no foreign keys and columns typed `bigint unsigned`.

What an existing MySQL database must do:

1. Run `sumak migrate plan` and read it. A `serial` column whose type differs gets a column type change, and each reference without a key gets an `ADD CONSTRAINT ... FOREIGN KEY`.
2. A type change that a foreign key blocks throws, naming the key. Existing rows must satisfy the keys the plan adds; fix orphaned rows first, or add the references later.
3. Apply with `sumak migrate push`.

#### SQL Server: constraint names

Unique, check and foreign-key constraints of a column now get the names PostgreSQL gives them: `<table>_<column>_key`, `<table>_<column>_check` and `<table>_<column>_fkey`. 0.2.x let SQL Server generate a name. A database created that way has constraints with generated names, so the diff cannot find them by the new name. Rename them once (`EXEC sp_rename`) or drop and re-create them.

#### Migration functions take schemas

`diffSchemas`, `planMigration` and `applyMigration` accept a `defineSchema()` value or a plain tables record on either side. `.unique()`, `.references()` and `.check()` added to an existing column are migrated on PostgreSQL, MySQL and SQL Server; SQLite still reports a warning.

**After**

```ts
import { planMigration } from "sumak/migrate"

planMigration(db, schema, schema).steps
```

#### CLI schema source

The CLI takes the `sumak()` instance of the app, whose schema is a `defineSchema()` value. A plain `{ tables }` object is no longer accepted.

**Before**

```ts old
export default defineConfig({
  dialect: "pg",
  driver: () => pgDriver(pool),
  schema: () => ({ tables }),
})
```

**After**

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

import { catalog } from "./src/schema.ts"

export default defineConfig({
  db: () =>
    sumak({
      dialect: pgDialect(),
      driver: pgDriver(new Pool({ connectionString: process.env.DATABASE_URL })),
      schema: catalog,
    }),
})
```

#### Objects beyond tables are typed chained calls

Enums, views, functions, triggers, RLS and policies are written as chained calls on the schema (`.views(...)`, `.functions(...)`, `.triggers(...)`, `.rls(...)`, `.policies(...)`). A view's rows and a function's arguments are typed, and a function is called as `db.fn.<key>(args)`. See [Schema as code](./README.md#schema-as-code). The key form of `defineSchema` (`views`, `functions`, `triggers`, `rls`, `policies` as keys holding DDL nodes) is still accepted, but the chained calls are the typed form; `enums` stays a key.

### Plugins

#### Plugin names are validated

A plugin that names a table the schema does not have throws when the instance is created (and in `db.use()`):

```text
Plugin "soft-delete" names the table "user", which is not in the schema. Tables: [users, posts].
```

A typo that used to make a plugin silently do nothing is now an error at start-up. Fix the name.

#### Plugins that used the old forms

**Before**

```ts old
sumak({ dialect: pgDialect(), tables, plugins: [softDelete({ tables: ["user"] })] })
```

**After**

```ts
import { softDelete, sumak } from "sumak"
import { pgDialect } from "sumak/pg"

sumak({ dialect: pgDialect(), schema, plugins: [softDelete({ tables: ["users"] })] })
```

The plugin factories (`softDelete`, `audit`, `multiTenant`, `queryLimit`, `optimisticLock`, `dataMasking`, `subjectType`, `caslAuthz`, `withSchema`, `camelCase`, `defaults`, `validators`, `normalizeStrings`, `debugLogger`) keep their options.

#### Views and row scoping

Selecting from or joining a `defineSchema` view whose query reads a table that `multiTenant` or `caslAuthz` scopes now throws `RowScopeError` at compile time. The database runs a view without the plugin, so the view would return every tenant's rows. Either list the view in `tables` (it needs the tenant column), or name it in the plugin option `unscopedViews: ["..."]`. See [Views and row scoping](./README.md#views-and-row-scoping).

### Types

- `.nullable()` on a column is removed: columns are nullable unless `.notNull()` or `.primaryKey()` (see [Columns are nullable by default](#columns-are-nullable-by-default)).
- `.defaultTo(v)` makes a column optional on insert. `generatedAlwaysAs` removes the column from insert and update.
- `Dialect<D>` and `Supports<D, F>` carry the dialect in the type of `Sumak<S, D>`. Code that is generic over the dialect still compiles; a method a dialect lacks has a `this` parameter whose error message reads, for example, `RETURNING is not available on mysql`.
- `InferSelectModel<T>`, `InferInsertModel<T>` and `InferUpdateModel<T>` are unchanged. A table of a schema is `InferSelectModel<typeof schema.tables.users>`.
- `setUnsafeWarnHandler` reports `sql.unsafe()` with `kind: "sql.unsafe"` (was `"unsafeRawExpr"`).
- The untyped AST factories (`col`, `lit`, `eq`, `and` as node builders, …) are no longer public. Build expressions with the methods above, `sql` and `expr(value)`; `.node` of an expression is its AST node where an API takes a node (for example `createTable` column defaults: `c.defaultTo(sql.lit(true).node)`).
