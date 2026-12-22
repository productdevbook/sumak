<p align="center">
  <br>
  <img src=".github/assets/cover.jpg" alt="sumak — Type-safe SQL query builder" width="100%">
  <br><br>
  <b style="font-size: 2em;">sumak</b>
  <br><br>
  Type-safe SQL query builder with powerful SQL printers.
  <br>
  Zero dependencies, AST-first, hookable, tree-shakeable. Pure TypeScript, works everywhere.
  <br><br>
  <a href="https://npmjs.com/package/sumak"><img src="https://img.shields.io/npm/v/sumak?style=flat&colorA=18181B&colorB=e11d48" alt="npm version"></a>
  <a href="https://npmjs.com/package/sumak"><img src="https://img.shields.io/npm/dm/sumak?style=flat&colorA=18181B&colorB=e11d48" alt="npm downloads"></a>
  <a href="https://bundlephobia.com/result?p=sumak"><img src="https://img.shields.io/bundlephobia/minzip/sumak?style=flat&colorA=18181B&colorB=e11d48" alt="bundle size"></a>
  <a href="https://github.com/productdevbook/sumak/blob/main/LICENSE"><img src="https://img.shields.io/github/license/productdevbook/sumak?style=flat&colorA=18181B&colorB=e11d48" alt="license"></a>
  <br><br>
  <a href="https://namespace.so/github-actions/?utm_source=oss&utm_campaign=productdevbook_sumak"><img alt="CI powered by Namespace" src="https://namespace.so/oss/badge.svg" height="28" /></a>
</p>

---

## Table of Contents

- [Install](#install)
- [Requirements](#requirements)
- [Quick Start](#quick-start)
- [Schema](#schema)
- [SELECT](#select)
- [WHERE Conditions](#where-conditions)
- [Joins](#joins)
- [Relations](#relations)
- [Expressions](#expressions)
- [Functions](#functions)
- [Subqueries](#subqueries)
- [Set Operations](#set-operations)
- [CTEs (WITH)](#ctes-with)
- [Conditional / Dynamic Queries](#conditional--dynamic-queries)
- [Pagination](#pagination)
- [Raw SQL](#raw-sql)
- [SQL files](#sql-files)
- [INSERT](#insert)
- [UPDATE](#update)
- [DELETE](#delete)
- [ON CONFLICT / Upsert](#on-conflict--upsert)
- [MERGE (SQL:2003)](#merge-sql2003)
- [Row Locking](#row-locking)
- [EXPLAIN](#explain)
- [Dialects](#dialects)
- [Schema Builder (DDL)](#schema-builder-ddl)
- [Full-Text Search](#full-text-search)
- [Temporal Tables (SQL:2011)](#temporal-tables-sql2011)
- [Compiled Queries](#compiled-queries)
- [Functions and Triggers](#functions-and-triggers)
- [Query Optimization](#query-optimization)
- [Plugins](#plugins)
- [Hooks](#hooks)
- [Transactions](#transactions)
- [Executing Queries (Driver)](#executing-queries-driver)
- [Testing](#testing)
- [Migrations](#migrations)
- [Schema as code](#schema-as-code)
- [Introspection](#introspection)
- [CLI](#cli)
- [Benchmarks](#benchmarks)
- [Examples](#examples)
- [Architecture](#architecture)
- [Acknowledgments](#acknowledgments)
- [License](#license)

---

## Install

```sh
npm install sumak
```

## Requirements

|            | Minimum | Tested                               |
| ---------- | ------- | ------------------------------------ |
| Node       | 22.12   | 22.12, 24, 26                        |
| Bun        | 1.3.0   | 1.3.0 and the latest                 |
| Deno       | 2.0.0   | 2.0.0 and the latest                 |
| TypeScript | 5.9     | 5.9 and 7                            |
| PostgreSQL | 15      | 15 to 19                             |
| MySQL      | 8.4     | 8.4, 9.7                             |
| MariaDB    | 10.11   | 10.11, 11.4, 11.8, 12.3              |
| SQLite     | 3.45    | 3.45.0 and the one in better-sqlite3 |
| SQL Server | 2019    | 2019, 2022, 2025                     |

Cloudflare Workers: supported, no compatibility flag.

A driver can need a newer version of its client or runtime, see [the driver table](#executing-queries-driver). [SQL files](#sql-files) need Node 22.15, and TypeScript 7.1 unless a command writes their types.

The package is ESM only. `require("sumak")` works too, because every supported Node version loads ESM from `require`. The TypeScript source and its maps are in the package, so "go to definition" opens the `.ts` file. [SECURITY.md](./SECURITY.md) says how to report a vulnerability and [CONTRIBUTING.md](./CONTRIBUTING.md) how to work on sumak.

## Quick Start

Describe the database with `defineSchema`, create an instance with `sumak`, and write queries. Every table, column and type comes from the schema; there is no code generation step.

<!-- docs:prelude shop -->

```ts
import { defineSchema, serial, text, integer, boolean, jsonb, sumak } from "sumak"
import { pgDialect } from "sumak/pg"

const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      email: text().notNull().unique(),
      age: integer(),
      active: boolean().notNull().defaultTo(true),
      managerId: integer(),
      meta: jsonb<{ plan: string; tags: string[] }>(),
    },
    posts: {
      id: serial().primaryKey(),
      userId: integer().notNull().references("users", "id"),
      title: text().notNull(),
      views: integer().notNull().defaultTo(0),
      published: boolean().notNull().defaultTo(false),
    },
  },
})

const db = sumak({ dialect: pgDialect(), schema })
```

Select. Every callback gets the tables by name, also when there is only one:

<!-- docs:prelude instances
import { sumak } from "sumak"
import type { Driver } from "sumak"
import { mssqlDialect } from "sumak/mssql"
import { mysqlDialect } from "sumak/mysql"
import { pgDialect } from "sumak/pg"
import { sqliteDialect } from "sumak/sqlite"

const mysqlDb = sumak({ dialect: mysqlDialect(), schema })
const sqliteDb = sumak({ dialect: sqliteDialect(), schema })
const mssqlDb = sumak({ dialect: mssqlDialect(), schema })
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
const live = sumak({ dialect: pgDialect(), schema, driver })
-->

```ts
db.selectFrom("users")
  .select("id", "name")
  .where(({ users }) => users.age.gte(18))
  .toSQL()
// SELECT "id", "name" FROM "users" WHERE ("age" >= $1)
// params: [18]
```

Insert:

```ts
db.insertInto("users").values({ name: "Alice", email: "alice@example.com" }).returning("id").toSQL()
// INSERT INTO "users" ("name", "email") VALUES ($1, $2) RETURNING "id"
// params: ["Alice","alice@example.com"]
```

`.toSQL()` returns `{ sql, params }`; values are always bound as parameters. To run a query, give `sumak()` a `driver` and end the chain with `.many()`, `.one()`, `.first()` or `.exec()` (see [Executing Queries](#executing-queries-driver)):

```ts norun
const adults = await db
  .selectFrom("users")
  .select("id", "name")
  .where(({ users }) => users.age.gte(18))
  .many()
// adults: { id: number; name: string }[]
```

> [!NOTE]
> Coming from sumak 0.8? In 0.9 the config of the CLI takes the `sumak()` instance of the app, and a script that applies statements which lose data passes `--yes`; the supported versions of the database clients are peer dependencies. See [MIGRATION.md](./MIGRATION.md#08-to-09); it also has the guides [from 0.7](./MIGRATION.md#07-to-08), [from 0.6](./MIGRATION.md#06-to-07), [from 0.5](./MIGRATION.md#05-to-06), [from 0.4](./MIGRATION.md#04-to-05), [from 0.3](./MIGRATION.md#03-to-04) and [from 0.2](./MIGRATION.md#02-to-03), with every breaking change before and after.

The examples below use the schema above, the PostgreSQL dialect, and `db` as defined here, unless a section says otherwise.

### Options of `sumak()`

`sumak()` throws `InvalidConfigError` for a key it does not know, with the nearest known one when there is one: `unknown option "optimise" (did you mean "optimize"?)`.

| Option          | Default                                          | What it does                                                                                                                                             |
| --------------- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dialect`       | none                                             | Required. `pgDialect()`, `mysqlDialect()`, `sqliteDialect()` or `mssqlDialect()`; each takes the server version (see [Dialects](#dialects)).             |
| `schema`        | none                                             | Required. The `defineSchema()` value.                                                                                                                    |
| `plugins`       | `[]`                                             | Plugins, applied in order.                                                                                                                               |
| `hooks`         | none                                             | Lifecycle hooks registered at construction; `db.hook()` adds more later.                                                                                 |
| `driver`        | none                                             | Runs what you build: `.many()`, `.exec()`, `.stream()`, `db.transaction()`, `db.batch()` and the rest of [Executing Queries](#executing-queries-driver). |
| `defaults`      | none                                             | `{ timeoutMs }`: a time limit for every statement without one of its own (see [Time limits and cancelling](#time-limits-and-cancelling)).                |
| `errors`        | see [Database errors](#database-errors)          | `{ params, wrapDriverErrors, callSite }`: what a `DbError` carries.                                                                                      |
| `onQuery`       | none                                             | Called around every driver call with a `QueryEvent` (see [Query events](#query-events)). An error it throws never reaches the query.                     |
| `onQueryError`  | `console.error`                                  | `(error, event) => void` for an error of a listener or a `log` function. The default prints once per listener.                                           |
| `log`           | `false`                                          | `true`, `"errors"` or a function (see [Logging](#logging-and-sensitive-columns)).                                                                        |
| `sqlComments`   | `false`                                          | Sends `/* label=... */` before a labelled statement (see [Labels](#labels)).                                                                             |
| `inList`        | `"values"`                                       | `"array"` binds an `in([...])` list as one array on PostgreSQL (see [Range and lists](#range-and-lists)).                                                |
| `normalize`     | `true`                                           | Exact normalisation of the final statement; `false` skips it, an object picks passes.                                                                    |
| `optimize`      | none                                             | `{ rules, maxIterations? }`: rewrite rules run before the plugins. No rule runs by default.                                                              |
| `maxParameters` | the database's limit, or the driver's when lower | The most values one statement may bind; see [Limits](#limits).                                                                                           |

## Schema

`defineSchema` takes the tables and, optionally, `casing`, [`relations`](#relations), enums, namespaces (`schemas`), `sequences`, `roles`, `grants`, views, functions, triggers, row level security and policies. It returns one frozen value that `sumak()`, the migration diff, the CLI and `generateSchemaCode` all read. Namespaces, sequences, roles and tables in another database are in [Migrations](#namespaces-and-sequences).

### Columns

A column is **nullable unless you say otherwise**: `.notNull()` or `.primaryKey()` makes it required. The types follow the database.

```ts
import { defineSchema, integer, serial, text, timestamp, uuid, varchar } from "sumak"

const schema = defineSchema({
  tables: {
    accounts: {
      id: serial().primaryKey(), // number, set by the database
      uuid: uuid().notNull().unique(),
      handle: varchar(40).notNull(),
      bio: text(), // string | null
      score: integer().notNull().defaultTo(0), // optional on insert
      createdAt: timestamp().notNull(),
    },
  },
})
```

- `serial()` and `bigserial()` are auto-increment integers. They are **not** a primary key: write `serial().primaryKey()`.
- `.defaultTo(value)` makes the column optional on insert. `.generatedAlwaysAs(expression)` leaves it out of insert and update. `.generatedAlwaysAsIdentity()`, `.generatedByDefaultAsIdentity()`, `.$defaultFn()` and `.$onUpdate()` are below.
- `.references("table", "column")` is a foreign key. Both names are checked against the schema.
- Also: `.unique()`, `.check()`, `.onDelete()`, `.onUpdate()`, `.comment()`, and `.sensitive()`, which keeps the column's values out of [logs and spans](#logging-and-sensitive-columns). Table level constraints, composite keys and indexes go through `defineTable(name, columns, { constraints, indexes })`.

The factories are `integer`, `bigint`, `smallint`, `serial`, `bigserial`, `text`, `varchar`, `char`, `boolean`, `timestamp`, `timestamptz`, `date`, `time`, `interval`, `uuid`, `json`, `jsonb`, `numeric`, `real`, `doublePrecision`, `bytea` and `enumType`. Import them from `sumak`.

#### Column names

A column has a TypeScript key and a database name. By default they are the same. `casing: "snake_case"` prints every key in snake case, and `.name()` sets one column's database name; `.name()` wins over `casing`. Table names are never cased: the key is the table's name.

```ts
import { defineSchema, serial, sumak, text, timestamp } from "sumak"
import { pgDialect } from "sumak/pg"

const schema = defineSchema({
  casing: "snake_case",
  tables: {
    users: {
      id: serial().primaryKey(),
      userName: text().notNull(), // "user_name"
      createdAt: timestamp(), // "created_at"
      nickName: text().name("nick"), // "nick"
    },
  },
})
const db = sumak({ dialect: pgDialect(), schema })

db.selectFrom("users").select("userName", "createdAt").toSQL()
// SELECT "user_name" AS "userName", "created_at" AS "createdAt" FROM "users"
```

Queries, hooks, plugin options and result rows use the keys; SQL, DDL, indexes, constraints, `generateDDL` and migrations use the database names. `selectAll()` and `returningAll()` come back under the keys. Two keys that print one name throw `InvalidSchemaError` at `defineSchema()`. In `renames`, `typeMigrations` and `backfill` a column is its database name. `sumak introspect` writes `casing: "snake_case"` when every column of the live schema fits it (`--casing auto|snake_case|none`). A plugin's default column (`deleted_at`, `tenant_id`, `created_at`, `version`, ...) is a database name: it must exist on every listed table, or `sumak()` throws `InvalidConfigError`. To read snake_case rows as camelCase, use `casing` instead of a plugin.

#### Column codecs

Every column has a codec: what a value becomes when it is bound against the column, and what the driver's value becomes when a row is read. You write and read the TypeScript type of the column on every database.

| Column                         | Read as                                     | Written                                                                      |
| ------------------------------ | ------------------------------------------- | ---------------------------------------------------------------------------- |
| `boolean()`                    | `boolean`                                   | `1` / `0` on SQLite                                                          |
| `timestamp()`, `timestamptz()` | `Date` (UTC)                                | a `Date`, or an ISO string with an offset, as UTC text                       |
| `date()`                       | `string` `"YYYY-MM-DD"`                     | that string or a `Date` (its UTC day)                                        |
| `bigint()`, `bigserial()`      | `bigint`, exact beyond 2^53                 | a `bigint`, an integer or a decimal string                                   |
| `bigint({ mode: "number" })`   | `number`; `ResultDecodeError` outside ±2^53 | the same                                                                     |
| `numeric()`                    | `string`                                    | a string or a number                                                         |
| `numeric({ mode: "number" })`  | `number`                                    | the same                                                                     |
| `json()`, `jsonb()`            | the parsed value                            | any value JSON can hold, as JSON text; do not call `JSON.stringify` yourself |
| `uuid()`, `time()`             | `string` (lower-case uuid)                  | a string                                                                     |

Rows are decoded from the schema before `result:transform` hooks and result plugins run: a selected column, an aliased one, a joined one, `select *` and `returning` all resolve to their column. `count()` is a number on every database, `sum()` and `avg()` are numbers, and the result of `jsonAgg`, `jsonBuildObject` and `toJson` is parsed where the driver returns text (SQLite, SQL Server). A value that cannot be decoded throws `ResultDecodeError` (`SUMAK_RESULT_DECODE`) with the `table`, `column` and codec, never the value. A column or expression sumak cannot resolve, and the rows of `db.raw` and `executeCompiled`, are returned as the driver gave them. [MIGRATION.md](./MIGRATION.md#values-in-and-out) lists what each database returned before.

#### Custom column types and `$type`

`customType` makes a column factory for a database type the built-in factories do not have. `dataType` is one name for every dialect, or a name per dialect; `codec` says how a value is bound and read back.

```ts
import { customType, defineSchema, serial, text } from "sumak"

const citext = customType<{ data: string }>({ dataType: { pg: "citext", mysql: "varchar(255)" } })
const vector = customType<{ data: number[]; config: number }>({
  dataType: (n) => ({ pg: `vector(${n})` }),
  codec: {
    name: "vector",
    encode: (v) => `[${v.join(",")}]`,
    decode: (v) => JSON.parse(String(v)) as number[],
  },
})

type UserId = string & { readonly __brand: "UserId" }

const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      email: citext().notNull().unique(),
      ref: text().$type<UserId>(),
      embedding: vector(3),
    },
  },
})
```

A dialect that `dataType` names no type for throws `UnsupportedDialectFeatureError` when DDL is printed (`generateDDL`, `diffSchemas`, `planMigration`); queries on the column still compile. A spec without `dataType` throws `InvalidSchemaError`.

`$type<V>()` narrows the select, insert and update types of a column to `V`, which must extend the column's type. It changes neither the DDL nor the codec. A brand does not travel through `.references()`: a foreign-key column is typed by its own factory, so write `$type<UserId>()` on the referencing column too.

#### PostgreSQL column types

`.array()` makes an array column; `sumak/pg` has the factories of the types only PostgreSQL has. Every other dialect throws `UnsupportedDialectFeatureError` when DDL is printed (`column type "text[]" (only PostgreSQL has this type) is not supported in mysql`); queries still compile.

```ts
import { defineSchema, integer, serial, text } from "sumak"
import { citext, inet, int4range, vector } from "sumak/pg"

const schema = defineSchema({
  casing: "snake_case",
  tables: {
    pages: {
      id: serial().primaryKey(),
      tagList: text().notNull().array(), // text[]    string[]
      scoreGrid: integer().notNull().array(2), // integer[][]  number[][]
      lastIp: inet(), // inet     string
      title: citext(), // citext   string; needs CREATE EXTENSION citext
      span: int4range(), // int4range string, as "[1,5)"
      embedding: vector(1536), // vector(1536)  number[]; needs CREATE EXTENSION vector
    },
  },
})
```

| Factory                                                                               | Type                    | In the application                                                            |
| ------------------------------------------------------------------------------------- | ----------------------- | ----------------------------------------------------------------------------- |
| `inet()`, `cidr()`, `macaddr()`, `tsvector()`, `citext()`, `geometry()`               | the same name           | `string` (`geometry` is PostGIS's hex text; the database needs the extension) |
| `int4range()`, `int8range()`, `numrange()`, `tsrange()`, `tstzrange()`, `daterange()` | the same name           | `string`, the text form `[1,5)`                                               |
| `vector(n)`                                                                           | `vector(n)` (pgvector)  | `number[]`; a value of another length throws                                  |
| `column.array(dims = 1)`                                                              | `text[]`, `integer[][]` | `T[]`, nested once per dimension                                              |

The dimensions of `.array(n)` are documentation: PostgreSQL stores them (`attndims`) but accepts an array of any depth in the column. An element is `null` where the column is nullable, so write `.notNull()` before `.array()` for `string[]`. `.array()` works on every factory including `customType`; an array's elements go through the element's codec, so `timestamptz().array()` is `Date[]`. An array default is written `.defaultTo(["a", "b"])` and printed as the literal `'{"a","b"}'`.

The schema does not create extensions and the diff does not manage them. `vector(1536)` to `vector(768)` diffs to `ALTER COLUMN … SET DATA TYPE vector(768)`; a `USING` clause comes only from `typeMigrations`. `introspect` and `sumak introspect` read an array back as `.array(attndims)` and a type with no factory as a `customType`.

#### Identity columns

`integer()`, `smallint()` and `bigint()` can be identity columns: the database numbers the rows. The column is NOT NULL and is not a primary key by itself.

```ts
import { bigint, defineSchema, integer, text } from "sumak"

const schema = defineSchema({
  tables: {
    tickets: {
      id: integer().generatedAlwaysAsIdentity({ startWith: 1000 }).primaryKey(),
      title: text().notNull(),
    },
  },
})
// PostgreSQL: "id" integer GENERATED ALWAYS AS IDENTITY (START WITH 1000) PRIMARY KEY NOT NULL
// SQL Server: [id] int IDENTITY(1000,1) PRIMARY KEY NOT NULL

bigint().generatedByDefaultAsIdentity() // an insert may set the value; PostgreSQL only
```

- `generatedAlwaysAsIdentity()`: the column is absent from insert and update rows, like `generatedAlwaysAs`; writing it throws `GeneratedColumnError`. `.overridingSystemValue()` before `.values()` lets an insert give it (PostgreSQL).
- `generatedByDefaultAsIdentity()`: optional on insert, writable on update. PostgreSQL only; SQL Server refuses it when DDL is printed (an IDENTITY column there refuses a value), and the message names `generatedAlwaysAsIdentity()`.
- Options: `startWith`, `incrementBy`; PostgreSQL also `minValue`, `maxValue`, `cache` and `cycle`. SQL Server takes the first two and throws `UnsupportedDialectFeatureError` for the rest. MySQL and SQLite throw it for any identity column and name `serial()`.
- A column cannot be an identity and also have `.defaultTo()` or `generatedAlwaysAs()`: `defineSchema()` throws `InvalidSchemaError`.
- A migration compares the kind (always or by default), not the options: they are creation parameters. A `serial` that becomes an identity column is four steps in one plan, not gated by `allowDestructive`: `DROP DEFAULT`, `DROP SEQUENCE`, `ADD GENERATED` and a `setval` that moves the sequence past the rows that exist. `ALWAYS` and `BY DEFAULT` swap with `SET GENERATED`. An identity column that becomes a `serial` throws `InvalidMigrationPlanError`; one that becomes a plain column is `DROP IDENTITY` and needs `allowDestructive`. SQL Server cannot add or change an IDENTITY in place (`InvalidMigrationPlanError`: rebuild the table); its `IDENTITY(1,1)` is a `serial()`.
- `introspectPg` and `sumak introspect` write `generatedAlwaysAsIdentity()` or `generatedByDefaultAsIdentity()`, with `startWith` and `incrementBy` when they are not 1.

#### Application-side defaults

`$defaultFn(fn)` makes the column optional on insert and binds `fn()` once per row that lacks it. `$onUpdate(fn)` appends `column = fn()` to every UPDATE, upsert update, MERGE update, `softDelete()` and `restore()` that does not set the column. The value goes through the column's codec like any other.

<!-- docs:setup
const crypto = { randomUUID: () => "018f4a2e-6c1b-7d3e-9f50-2a7b8c9d0e1f" }
const Date = class extends globalThis.Date {
  constructor() {
    super("2026-01-31T09:30:00.000Z")
  }
}
-->

```ts
import { defineSchema, sumak, text, timestamp, uuid } from "sumak"
import { pgDialect } from "sumak/pg"

const schema = defineSchema({
  casing: "snake_case",
  tables: {
    notes: {
      id: uuid()
        .notNull()
        .$defaultFn(() => crypto.randomUUID())
        .primaryKey(),
      body: text().notNull(),
      updatedAt: timestamp().$onUpdate(() => new Date()),
    },
  },
})
const db = sumak({ dialect: pgDialect(), schema })

db.insertInto("notes").values({ body: "hi" }).toSQL()
// INSERT INTO "notes" ("body", "id") VALUES ($1, $2)
// params: ["hi","018f4a2e-6c1b-7d3e-9f50-2a7b8c9d0e1f"]

db.update("notes")
  .set({ body: "yo" })
  .where(({ notes }) => notes.body.eq("hi"))
  .toSQL()
// UPDATE "notes" SET "body" = $1, "updated_at" = $2 WHERE ("body" = $3)
// params: ["yo","2026-01-31T09:30:00.000Z","hi"]
```

- The function runs when the statement is built (`toSQL()`, `.many()`, `.exec()`, `.stream()`), once per row, never when the builder is made. A key in the row wins, `null` included; a key whose value is `undefined` counts as absent. A function that returns `undefined` throws `InvalidParameterError` naming the column; one that throws propagates.
- In a `toCompiled()` query or `db.prepared()` the value is read at each call, and `.sql` shows a placeholder.
- It does not run for `insertInto().fromSelect()`, `.defaultValues()`, `onConflict().doNothing()` or DELETE.
- Neither changes the DDL, the diff or the introspected code. `$defaultFn` may be combined with `.defaultTo()`: the function wins when the call omits the column.
- `audit()` stamps `updated_at` with `CURRENT_TIMESTAMP` in SQL and skips a column the statement already sets; use `audit()` or `$onUpdate` for a column, not both.

### MySQL, SQLite and SQL Server types

```ts
import { defineSchema, defineTable, integer, serial, text, timestamp } from "sumak"
import { datetime2, money, nvarchar } from "sumak/mssql"
import { decimal, mediumint, tinyint, year } from "sumak/mysql"
import { blob } from "sumak/sqlite"
```

| Factory                                                      | Type                        | In the application  |
| ------------------------------------------------------------ | --------------------------- | ------------------- |
| `tinyint({ unsigned })`, `mediumint({ unsigned })`, `year()` | the same name (MySQL)       | `number`            |
| `decimal(p, s)`                                              | `decimal(p,s)`, any dialect | `string`, `"12.50"` |
| `blob()`                                                     | `blob` (SQLite)             | `Uint8Array`        |
| `nvarchar(n)`, `nvarchar("max")`                             | `nvarchar(n)` (SQL Server)  | `string`            |
| `datetime2(p)`                                               | `datetime2(p)` (SQL Server) | `Date`              |
| `money()`                                                    | `money` (SQL Server)        | `string`            |

A factory on another dialect throws `UnsupportedDialectFeatureError` when DDL is printed. `timestamp()` and `timestamptz()` print `datetime(6)` on MySQL, and the value is stored in UTC whatever the session `time_zone` is; a `Date` holds milliseconds, so microseconds are cut on read.

SQLite table options go on `defineTable`: `defineTable("kv", columns, { strict: true, withoutRowid: true })` prints `) STRICT, WITHOUT ROWID`. A STRICT table allows only INTEGER, REAL, TEXT, BLOB and ANY, so `boolean`, `smallint`, `integer` and `bigint` print INTEGER, `real` and `doublePrecision` print REAL, `bytea` and `blob` print BLOB and every other factory prints TEXT. WITHOUT ROWID needs a primary key and refuses `serial()`. A migration that changes either option [rebuilds the table](#sqlite-table-rebuilds); `introspect` reads both from `pragma_table_list` (SQLite 3.37 and later).

### Enumerated text columns

```ts
import { defineSchema, serial, text } from "sumak"

const schema = defineSchema({
  tables: {
    orders: { id: serial().primaryKey(), status: text().oneOf(["draft", "paid"]).notNull() },
  },
})
// status: "draft" | "paid"
// PostgreSQL, SQLite: "status" text NOT NULL CONSTRAINT "orders_status_check" CHECK (("status" IN ('draft', 'paid')))
// SQL Server:         [status] nvarchar(max) NOT NULL CONSTRAINT [orders_status_check] CHECK (([status] IN (N'draft', N'paid')))
// MySQL:              `status` enum('draft','paid') NOT NULL
```

`oneOf` works on `text`, `varchar` and `char`. `enumType(...values)` is an alias, and a `namedEnum` column prints this form on MySQL, SQLite and SQL Server (PostgreSQL keeps its type). Adding a value diffs to `DROP CONSTRAINT` then `ADD CONSTRAINT` (`MODIFY COLUMN` on MySQL) and is not destructive; SQLite below 3.53 [rebuilds the table](#sqlite-table-rebuilds) instead. MySQL outside strict mode stores `''` for a value not in the list; sumak does not set `sql_mode`.

### Row types (`InferSelectModel`, etc.)

Three helpers give the row shapes of one table, for function arguments, API responses and form payloads:

```ts
import { defineSchema, serial, text, boolean, integer } from "sumak"
import type { InferSelectModel, InferInsertModel, InferUpdateModel } from "sumak"

const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      active: boolean().notNull().defaultTo(true),
      age: integer(),
    },
  },
})

type User = InferSelectModel<typeof schema.tables.users>
//   { id: number; name: string; active: boolean; age: number | null }

type NewUser = InferInsertModel<typeof schema.tables.users>
//   { name: string; id?: number; active?: boolean; age?: number | null }

type UserUpdate = InferUpdateModel<typeof schema.tables.users>
//   { id?: number; name?: string; active?: boolean; age?: number | null }
```

`InferSelectModel` keeps every column required and nullable columns as `T | null`. `InferInsertModel` makes generated, defaulted and nullable columns optional. `InferUpdateModel` makes every column optional.

The row of a query is `InferRow`. `$notNull`, `$narrowType` and `$castTo` change that type and nothing else: no value is checked.

```ts
import type { InferRow } from "sumak"

const active = db.selectFrom("users").select("id", "age")
type ActiveUser = InferRow<typeof active>
//   { id: number; age: number | null }

active.$notNull<"age">() // age: number
active.$narrowType<{ age: 18 | 21 }>() // must fit the current type
active.$castTo<{ id: number; age: number }>() // any type
```

### Validators from the schema

`sumak/validate` turns a table into a [Standard Schema](https://standardschema.dev), which form, router and RPC libraries accept.

```ts
import { defineSchema, integer, serial, text, varchar } from "sumak"
import { insertSchema } from "sumak/validate"

const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: varchar(20).notNull(),
      role: text().notNull().oneOf(["admin", "member"]).defaultTo("member"),
      age: integer(),
    },
  },
})

const newUser = insertSchema(schema, "users")
newUser["~standard"].validate({ name: "Ada" }) // { value: { name: "Ada" } }
newUser["~standard"].validate({ role: "root" }) // { issues }, one for "name" and one for "role"
```

- `insertSchema` requires every NOT NULL column without a default and refuses an unknown key and a generated column. `updateSchema` makes every column optional. `selectSchema` is the row as read.
- All issues come at once, each with `path: [column]`. A message never holds the value, and the value is returned unchanged.
- `numeric` takes a finite number or a decimal string. A `customType` column takes any value but null.

### Enums, views, functions

`namedEnum(name, values)` is a PostgreSQL enum whose `.column()` is typed as the union of its values. Views are written as queries on the tables and the views before them; a view's row type is the row of its query, and a view can be selected from and joined but not written. See [Schema as code](#schema-as-code).

## SELECT

```ts
import { val } from "sumak"
import { upper } from "sumak/pg"

// Columns by name
db.selectFrom("users").select("id", "name").toSQL()
// SELECT "id", "name" FROM "users"

// Every column
db.selectFrom("users").selectAll().toSQL()
// SELECT * FROM "users"

// Output names, computed columns and functions: an object, with or without the tables
db.selectFrom("users")
  .select(({ users }) => ({ id: users.id, shout: upper(users.name) }))
  .toSQL()
// SELECT "id" AS "id", UPPER("name") AS "shout" FROM "users"

// DISTINCT, ORDER BY, LIMIT, OFFSET
db.selectFrom("users").select("name").distinct().orderBy("name").limit(10).offset(20).toSQL()
// SELECT DISTINCT "name" FROM "users" ORDER BY "name" ASC LIMIT $1 OFFSET $2
// params: [10,20]

// Every column but some, in schema order
db.selectFrom("posts").selectAllExcept("published", "views").toSQL()
// SELECT "id", "userId", "title" FROM "posts"

// Without FROM
db.select(() => ({ one: val(1) })).toSQL()
// SELECT $1::int4 AS "one"
// params: [1]
```

`limit` and `offset` take a non-negative safe integer or a `placeholder()`. Both are bound, so every page has one SQL text. `-1`, `1.5`, `NaN` and a string throw `InvalidArgumentError`, so a page size from user input has to be checked before it gets here; a placeholder is checked at each call. SQL Server needs an `orderBy()` for an offset, 0 included. Window frame offsets follow the same rule.

`selectAllExcept` comes before a join and needs a table, not a view, a CTE or a derived table. On PostgreSQL a bound number, boolean or `Date` in a select list gets a cast, so it comes back as its own type and not as text.

### The scope

Every callback (`where`, `select`, `orderBy`, `having`, the `on` of a join) receives the tables in the query as an object, keyed by name or alias. This holds for one table as well, so a query keeps its shape when a join is added later.

```ts
db.selectFrom("users", "u")
  .select(({ u }) => ({ id: u.id, name: u.name }))
  .where(({ u }) => u.active.eq(true))
  .orderBy(({ u }) => u.name)
  .toSQL()
// SELECT "id" AS "id", "name" AS "name" FROM "users" AS "u" WHERE ("active" = $1) ORDER BY "name" ASC
// params: [true]
```

The row starts empty and holds exactly what you select. Names given to `select("a", "b")` must be unique in scope; `selectAll()` over tables that share a column name is a type error, so use `selectAll("posts")` or name the columns. A bare column name in a query with several tables is qualified for you when the query is built, also for a `where` written before the join.

```ts
const query = db
  .selectFrom("users")
  .innerJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
  .select(({ users, posts }) => ({ author: users.name, title: posts.title }))
// rows: { author: string; title: string }[]
query.toSQL()
// SELECT "users"."name" AS "author", "posts"."title" AS "title" FROM "users" INNER JOIN "posts" ON ("posts"."userId" = "users"."id")
```

`select("id")` in that query would be a type error: `id` exists in both tables. Name the table instead.

### WHERE and HAVING

`where`, `orWhere` and `having` take a callback or an expression. Several `where` calls are joined with AND. A `where` callback that returns nothing throws an `InvalidArgumentError` that names the missing `return`.

```ts
db.selectFrom("users")
  .select("id")
  .where(({ users }) => users.age.gt(18))
  .where(({ users }) => users.active.eq(true))
  .orWhere(({ users }) => users.name.like("a%"))
  .toSQL()
// SELECT "id" FROM "users" WHERE ((("age" > $1) AND ("active" = $2)) OR ("name" LIKE $3))
// params: [18,true,"a%"]
```

Comparing with `null` never matches in SQL, so `eq(null)` is a type error and throws at runtime. Use `isNull()`:

```ts norun
db.selectFrom("users")
  .select("id")
  // @ts-expect-error eq() does not take null
  .where(({ users }) => users.age.eq(null))
  .toSQL()
```

### GROUP BY, ORDER BY

```ts
import { count, sum } from "sumak/pg"

db.selectFrom("posts")
  .select(({ posts }) => ({ userId: posts.userId, n: count(), views: sum(posts.views) }))
  .groupBy("userId")
  .having(() => count().gt(1))
  .orderBy("n", "DESC")
  .toSQL()
// SELECT "userId" AS "userId", COUNT(*) AS "n", SUM("views") AS "views" FROM "posts" GROUP BY "userId" HAVING (COUNT(*) > $1) ORDER BY "n" DESC
// params: [1]

// Expressions, several keys, NULLS FIRST / LAST
db.selectFrom("users")
  .select("id")
  .orderBy(({ users }) => [users.age.desc().nullsLast(), users.id])
  .toSQL()
// SELECT "id" FROM "users" ORDER BY "age" DESC NULLS LAST, "id" ASC
```

`nullsFirst()` and `nullsLast()` work on every database. MySQL, MariaDB and SQL Server have no such clause, so sumak adds a sort key there and writes the expression twice: it has to be a column or a deterministic expression.

### DISTINCT ON and ties

```ts
// The most viewed post of each user
db.selectFrom("posts")
  .select("userId", "title")
  .distinctOn("userId")
  .orderBy("userId")
  .orderBy("views", "DESC")
  .toSQL()
// SELECT DISTINCT ON ("userId") "userId", "title" FROM "posts" ORDER BY "userId" ASC, "views" DESC

// The ten most viewed, and every post as viewed as the tenth
db.selectFrom("posts").select("id").orderBy("views", "DESC").limit(10, { withTies: true }).toSQL()
// SELECT "id" FROM "posts" ORDER BY "views" DESC FETCH FIRST $1 ROWS WITH TIES
// params: [10]
```

Both work on every database: where the clause is missing, sumak prints a derived table with `ROW_NUMBER()` or `RANK()`.

- `distinctOn` outside PostgreSQL needs an `orderBy()` that starts with all its keys, and refuses `selectAll()`, a lock and a set operation.
- `withTies` needs `orderBy()` and refuses `lock()`. MySQL and SQLite also refuse `offset()`, `distinct()`, `selectAll()` and a set operation, SQL Server `offset()` and a set operation.

### Counting

```ts norun
await db.count("users") // number
await db.count("users", ({ users }) => users.active.eq(true))
await db.selectFrom("users").select("name").distinct().count()
```

`count()` of a query counts the rows the query returns, so it keeps `limit()` and `offset()`; for the total of a paged list use [`paginate`](#pagination). `toCountSQL()` is the statement without running it.

```ts
db.toCountSQL("users", ({ users }) => users.active.eq(true))
// SELECT COUNT(*) AS "count" FROM "users" WHERE ("active" = $1)
// params: [true]
```

### ROLLUP, CUBE and GROUPING SETS

`rollup`, `cube` and `groupingSets` go in `groupBy`. `grouping(column)` is 1 on a subtotal row where the column was rolled up and 0 on a row that has its value. Each database has its own forms, so they are imported from the dialect entry:

|                | PostgreSQL | MySQL | SQLite | SQL Server |
| -------------- | :--------: | :---: | :----: | :--------: |
| `rollup`       |    yes     |  yes  |   no   |    yes     |
| `cube`         |    yes     |  no   |   no   |    yes     |
| `groupingSets` |    yes     |  no   |   no   |    yes     |
| `grouping`     |    yes     |  yes  |   no   |    yes     |

```ts
import { count, grouping, rollup } from "sumak/pg"

db.selectFrom("posts")
  .select(({ posts }) => ({ userId: posts.userId, n: count(), subtotal: grouping(posts.userId) }))
  .groupBy(({ posts }) => rollup(posts.userId))
  .toSQL()
// SELECT "userId" AS "userId", COUNT(*) AS "n", GROUPING("userId") AS "subtotal" FROM "posts" GROUP BY ROLLUP ("userId")
```

MySQL has `WITH ROLLUP` instead, and it can be the only GROUP BY item:

```ts
import { count, rollup } from "sumak/mysql"

mysqlDb
  .selectFrom("posts")
  .select(({ posts }) => ({ userId: posts.userId, n: count() }))
  .groupBy(({ posts }) => rollup(posts.userId))
  .toSQL()
// SELECT `userId` AS `userId`, COUNT(*) AS `n` FROM `posts` GROUP BY `userId` WITH ROLLUP
```

SQLite has none of the three. `sumak/sqlite` does not export them, and a query that reaches the printer with one throws.

### Index hints and samples

A hint is printed for its own database only, so one query can carry hints for several:

```ts
db.selectFrom("posts", { hints: { mysql: { useIndex: ["idx_a"] }, mssql: { table: ["NOLOCK"] } } })
  .select("id")
  .option({ mssql: ["RECOMPILE"] })
  .toSQL()
// SELECT "id" FROM "posts"
// MySQL:      SELECT `id` FROM `posts` USE INDEX (`idx_a`)
// SQL Server: SELECT [id] FROM [posts] WITH (NOLOCK) OPTION (RECOMPILE)

db.tableSample("posts", { method: "bernoulli", percent: 1, seed: 42 }).select("id").toSQL()
// SELECT "id" FROM "posts" TABLESAMPLE BERNOULLI (1) REPEATABLE (42)
```

- MySQL: `useIndex`, `forceIndex`, `ignoreIndex`. SQL Server: `table` (a closed list) and `index`. SQLite: `indexedBy` or `notIndexed: true`. The hint types are experimental.
- `option()` is for the whole statement: call it last on a set operation, not on an operand.
- `tableSample` is PostgreSQL and SQL Server. SQL Server has the method `"system"` only.

## WHERE Conditions

Every expression has the comparison methods. The right side is a value of the column's type, bound as a parameter, or another expression.

### Comparisons

```ts
db.selectFrom("users")
  .select("id")
  .where(({ users }) => users.age.eq(30)) // =
  .where(({ users }) => users.age.neq(30)) // !=
  .where(({ users }) => users.age.gt(30)) // >
  .where(({ users }) => users.age.gte(30)) // >=
  .where(({ users }) => users.age.lt(30)) // <
  .where(({ users }) => users.age.lte(30)) // <=
  .toSQL()
// SELECT "id" FROM "users" WHERE (((((("age" = $1) AND ("age" != $2)) AND ("age" > $3)) AND ("age" >= $4)) AND ("age" < $5)) AND ("age" <= $6))
// params: [30,30,30,30,30,30]
```

### Pattern matching

```ts
db.selectFrom("users")
  .select("id")
  .where(({ users }) => users.name.like("A%"))
  .where(({ users }) => users.email.like("%@spam.test", { negate: true }))
  .where(({ users }) => users.name.like("a%", { insensitive: true })) // ILIKE
  .toSQL()
// SELECT "id" FROM "users" WHERE ((("name" LIKE $1) AND ("email" NOT LIKE $2)) AND ("name" ILIKE $3))
// params: ["A%","%@spam.test","a%"]
```

`insensitive` is `ILIKE` on PostgreSQL and `LOWER()` on both sides on MySQL, MariaDB and SQL Server, where an index on the column may not be used. SQLite throws: its `LIKE` already ignores ASCII case.

To match user text literally, use `contains`, `startsWith` or `endsWith`. They escape `%` and `_`, and take `insensitive` and `negate` like `like`:

```ts
db.selectFrom("users")
  .select("id")
  .where(({ users }) => users.name.contains("50%"))
  .toSQL()
// SELECT "id" FROM "users" WHERE ("name" LIKE $1 ESCAPE '\')
// params: ["%50\\%%"]
```

`%` and `_` in a pattern of `like` are wildcards. For your own pattern around user text, run the text through `escapeLike(text, escape = "\\")` and pass the same character as `escape`: `like` then prints `ESCAPE '<c>'` on every database, so the pattern means the same everywhere. Without `escape`, PostgreSQL, MySQL and MariaDB read a backslash as the escape and SQLite and SQL Server have none. `escapeLike` also escapes `[`, a wildcard on SQL Server. An `escape` that is not one character, is NUL, or is `%`, `_` or `[` throws `InvalidArgumentError`.

```ts
import { escapeLike } from "sumak"

const term = "50%" // user text

db.selectFrom("users")
  .select("id")
  .where(({ users }) => users.name.like(`${escapeLike(term, "!")}%`, { escape: "!" }))
  .toSQL()
// SELECT "id" FROM "users" WHERE ("name" LIKE $1 ESCAPE '!')
// params: ["50!%%"]
```

### Range and lists

```ts
db.selectFrom("users")
  .select("id")
  .where(({ users }) => users.age.between(18, 65))
  .where(({ users }) => users.id.in([1, 2, 3]))
  .where(({ users }) => users.id.in([4, 5], { negate: true })) // NOT IN
  .toSQL()
// SELECT "id" FROM "users" WHERE ((("age" BETWEEN $1 AND $2) AND ("id" IN ($3, $4, $5))) AND ("id" NOT IN ($6, $7)))
// params: [18,65,1,2,3,4,5]
```

On PostgreSQL, `sumak({ inList: "array" })` binds a list as one array, so every list length has one SQL text. Lists of json and array columns stay as they are.

```ts
import { sumak } from "sumak"
import { pgDialect } from "sumak/pg"

const arrays = sumak({ dialect: pgDialect(), schema, inList: "array" })

arrays
  .selectFrom("users")
  .select("id")
  .where(({ users }) => users.id.in([1, 2, 3]))
  .toSQL()
// SELECT "id" FROM "users" WHERE ("id" = ANY($1::int4[]))
// params: [[1,2,3]]
```

### Rows of values

`tuple` compares several columns at once. SQL Server has no row values, so the comparison is written out there with AND and OR.

```ts
import { tuple } from "sumak/pg"

db.selectFrom("posts")
  .select("id")
  .where(({ posts }) =>
    tuple(posts.userId, posts.views).in([
      [1, 10],
      [2, 20],
    ]),
  )
  .toSQL()
// SELECT "id" FROM "posts" WHERE (("userId", "views") IN (($1, $2), ($3, $4)))
// params: [1,10,2,20]
```

### Equality on several columns

`whereEq` is on select, update and delete. `null` becomes `IS NULL`, `undefined` and an empty object throw.

```ts
db.selectFrom("users").select("id").whereEq({ age: 30, managerId: null }).toSQL()
// SELECT "id" FROM "users" WHERE (("age" = $1) AND ("managerId" IS NULL))
// params: [30]
```

Do not pass a request body to it: the caller would choose which columns are filtered.

### Null checks

```ts
db.selectFrom("users")
  .select("id")
  .where(({ users }) => users.age.isNull())
  .toSQL()
// SELECT "id" FROM "users" WHERE ("age" IS NULL)

db.selectFrom("users")
  .select("id")
  .where(({ users }) => users.age.isNull({ negate: true }))
  .toSQL()
// SELECT "id" FROM "users" WHERE ("age" IS NOT NULL)
```

### Null-safe comparison

```ts
db.selectFrom("users")
  .select("id")
  .where(({ users }) => users.age.distinctFrom(30)) // IS DISTINCT FROM, null-safe
  .toSQL()
// SELECT "id" FROM "users" WHERE ("age" IS DISTINCT FROM $1)
// params: [30]
```

### Logical combinators

`and`, `or` and `not` take any number of boolean expressions. `.and()`, `.or()` and `.not()` are also methods.

```ts
import { and, or, not } from "sumak"

db.selectFrom("users")
  .select("id")
  .where(({ users }) =>
    and(users.active.eq(true), or(users.age.gte(18), not(users.email.like("%@kids.test")))),
  )
  .toSQL()
// SELECT "id" FROM "users" WHERE (("active" = $1) AND (("age" >= $2) OR (NOT ("email" LIKE $3))))
// params: [true,18,"%@kids.test"]
```

### Column to column

```ts
db.selectFrom("users")
  .select("id")
  .where(({ users }) => users.id.eq(users.managerId))
  .toSQL()
// SELECT "id" FROM "users" WHERE ("id" = "managerId")
```

## Joins

The `on` callback sees the tables so far plus the one being joined. `innerJoin`, `leftJoin`, `rightJoin`, `fullJoin` and `crossJoin` exist. **The table on the null-extended side of an outer join is typed nullable** in everything after it.

```ts
// LEFT JOIN: posts.title is string | null afterwards
db.selectFrom("users")
  .leftJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
  .select(({ users, posts }) => ({ name: users.name, title: posts.title }))
  .toSQL()
// SELECT "users"."name" AS "name", "posts"."title" AS "title" FROM "users" LEFT JOIN "posts" ON ("posts"."userId" = "users"."id")
```

An alias is a second argument. Joining a table twice (a self join) needs one:

```ts
db.selectFrom("users", "employee")
  .leftJoin("users", "manager", ({ employee, manager }) => manager.id.eq(employee.managerId))
  .select(({ employee, manager }) => ({ employee: employee.name, manager: manager.name }))
  .toSQL()
// SELECT "employee"."name" AS "employee", "manager"."name" AS "manager" FROM "users" AS "employee" LEFT JOIN "users" AS "manager" ON ("manager"."id" = "employee"."managerId")
```

Joining a name that is already in the query throws and says to pass an alias. A derived table, a `values()` source or a CTE is joined like a table; a lateral join may also read the tables before it.

```ts
const recent = db
  .selectFrom("posts")
  .select("userId", "title")
  .where(({ posts }) => posts.published.eq(true))
  .as("recent")

db.selectFrom("users")
  .innerJoin(recent, ({ users, recent }) => recent.userId.eq(users.id))
  .select(({ users, recent }) => ({ name: users.name, title: recent.title }))
  .toSQL()
// SELECT "users"."name" AS "name", "recent"."title" AS "title" FROM "users" INNER JOIN (SELECT "userId", "title" FROM "posts" WHERE ("published" = $1)) AS "recent" ON ("recent"."userId" = "users"."id")
// params: [true]
```

### Lateral joins

`innerJoinLateral`, `leftJoinLateral` and `crossJoinLateral` take a callback that returns the source. The condition is optional.

```ts
db.selectFrom("users")
  .leftJoinLateral(({ users }) =>
    db
      .selectFrom("posts")
      .select("title")
      .where(({ posts }) => posts.userId.eq(users.id))
      .orderBy("views", "DESC")
      .limit(1)
      .as("top"),
  )
  .select("name", "title")
  .toSQL()
// SELECT "name", "title" FROM "users" LEFT JOIN LATERAL (SELECT "title" FROM "posts" WHERE ("userId" = "users"."id") ORDER BY "views" DESC LIMIT $1) AS "top" ON TRUE
// params: [1]
```

PostgreSQL and MySQL have `LATERAL`. SQL Server prints `CROSS APPLY` and `OUTER APPLY`, which have no ON: put the condition in the subquery's WHERE. A lateral subquery throws on MariaDB and SQLite; a table function works there.

### Table functions

A function that returns rows is a source once it is named with `.as()`.

| Function                             | PostgreSQL             | MySQL, MariaDB | SQLite      | SQL Server               |
| ------------------------------------ | ---------------------- | -------------- | ----------- | ------------------------ |
| `generateSeries(start, stop, step?)` | `generate_series`      | no             | no          | `GENERATE_SERIES` (2022) |
| `unnest(array)`                      | `unnest`               | no             | no          | no                       |
| `jsonElements(json, { type })`       | `jsonb_array_elements` | `JSON_TABLE`   | `json_each` | `OPENJSON`               |
| `jsonEntries(json)`                  | `jsonb_each`           | no             | `json_each` | `OPENJSON`               |
| `stringSplit(text, separator)`       | `string_to_table`      | no             | no          | `STRING_SPLIT`           |

```ts
import { generateSeries, jsonElements } from "sumak/pg"

db.selectFrom(generateSeries(1, 10).as("d", ["n"]))
  .select("n")
  .toSQL()
// SELECT "n" FROM generate_series(CAST($1 AS int4), CAST($2 AS int4)) AS "d"("n")
// params: [1,10]

db.selectFrom("users")
  .crossJoinLateral(({ users }) => jsonElements(users.meta.at("tags"), { type: "text" }).as("tag"))
  .select("name", "value")
  .toSQL()
// SELECT "name", "tag"."value" FROM "users" CROSS JOIN LATERAL jsonb_array_elements_text(CAST("users"."meta"->'tags' AS jsonb)) AS "tag"("value")
```

- `type` is `"text"`, `"integer"`, `"number"` or `"json"`. `"integer"` has 32 bits. An object or a list read as `"text"` is its JSON text on PostgreSQL and SQLite and NULL on the others.
- `stringSplit` on SQL Server takes one character and returns the parts in no order.
- Row-scoping plugins do not filter a function; they filter the tables around it and the subqueries in its arguments.

## Relations

`relations` in `defineSchema` says how the tables belong together, and `.with()` reads the related rows in the same statement.

```ts
import { defineSchema, integer, serial, sumak, text } from "sumak"
import { pgDialect } from "sumak/pg"

const schema = defineSchema({
  tables: {
    users: { id: serial().primaryKey(), name: text().notNull() },
    posts: { id: serial().primaryKey(), userId: integer().notNull(), title: text().notNull() },
  },
  relations: (r) => ({
    users: { posts: r.many("posts", { from: "id", to: "userId" }) },
    posts: { author: r.one("users", { from: "userId", to: "id" }) },
  }),
})
const db = sumak({ dialect: pgDialect(), schema })

// { name: string; posts: { id: number; title: string }[] }[]
db.selectFrom("users")
  .select("name")
  .with({ posts: { select: ["id", "title"] } })
  .toSQL()
// SELECT "name", (SELECT coalesce(json_agg("sumak_r"), '[]') FROM (SELECT "id", "title" FROM "posts" WHERE ("userId" = "users"."id")) AS "sumak_t" CROSS JOIN LATERAL (SELECT "sumak_t"."id", "sumak_t"."title") AS "sumak_r") AS "posts" FROM "users"

// The last three posts of each user, with their author
db.selectFrom("users")
  .select("name")
  .with({
    posts: {
      select: ["title"],
      where: ({ posts }) => posts.title.neq(""),
      orderBy: ({ posts }) => posts.id.desc(),
      limit: 3,
      with: { author: true },
    },
  })
```

- It is one statement on every database, to any depth. `true` reads every column.
- `many()` gives an array, `[]` for no rows, and takes `select`, `where`, `orderBy`, `limit` (per parent row) and `with`. `one()` gives the row or `null`, also over a NOT NULL foreign key, because a plugin can filter the row out; it takes `select`, `where` and `with`.
- `from` and `to` are column keys, or lists of the same length for a composite key. The `to` of a `one()` is the primary key or a unique key of the table.
- A relation creates no foreign key, and a migration does not see it. Many to many goes through the join table with two levels of `with`.
- `multiTenant`, `softDelete` and `caslAuthz` filter the related tables too. `.with("name", query)` still adds a CTE.

### Nested rows by hand

`jsonArrayFrom(query)` and `jsonObjectFrom(query)` are the same thing for any query. `jsonObjectFrom` gives the first row or `null`.

```ts
import { jsonArrayFrom } from "sumak"

db.selectFrom("users").select(({ users }) => ({
  id: users.id,
  posts: jsonArrayFrom(
    db
      .selectFrom("posts")
      .select("id", "title")
      .where(({ posts }) => posts.userId.eq(users.id)),
  ),
}))
```

- A nested value has the type and the value of a flat select: dates, bigints and numerics are decoded by their column.
- It is allowed only as an item of a select list. The nested query cannot use `distinct`, `distinctOn` or a set operation, nor, on MariaDB, grouping, an aggregate, a window function or a CTE.

## Expressions

`Expression<T>` is the one expression class. A column from the scope is one, so are the results of functions, `val()` and `sql`. Everywhere an expression is expected you may pass a plain value instead, and it is bound as a parameter.

`val(x)` is a bound parameter. `sql.lit(x)` writes the value into the statement, which is what DDL needs: column defaults, function bodies and trigger arguments cannot hold parameters.

### Computed columns and arithmetic

```ts
db.selectFrom("posts")
  .select(({ posts }) => ({
    id: posts.id,
    doubled: posts.views.mul(2),
    shifted: posts.views.add(1).sub(posts.id),
  }))
  .toSQL()
// SELECT "id" AS "id", ("views" * $1) AS "doubled", (("views" + $2) - "id") AS "shifted" FROM "posts"
// params: [2,1]
```

`add`, `sub`, `mul`, `div`, `mod` and `neg` are methods on a numeric expression. The result is `number | null` when either side can be null. `.cast<R>(dataType)` is `CAST(x AS type)` with the result type you give.

`.collate(name)` on a string sets the collation in WHERE, ORDER BY and SELECT: `users.name.collate("C").asc()` prints `"name" COLLATE "C" ASC`. The name is part of the SQL text, so never take it from user input; a character outside an identifier throws `UnsafeInputError`.

### CASE / WHEN

```ts
import { case_, caseOn } from "sumak/pg"

db.selectFrom("users")
  .select(({ users }) => ({
    label: case_()
      .when(users.age.lt(18), "minor")
      .when(users.age.lt(65), "adult")
      .else_("senior")
      .end(),
    plan: caseOn(users.active).when(true, "enabled").else_("disabled").end(),
  }))
  .toSQL()
// SELECT CASE WHEN ("age" < $1) THEN $2 WHEN ("age" < $3) THEN $4 ELSE $5 END AS "label", CASE "active" WHEN $6 THEN $7 ELSE $8 END AS "plan" FROM "users"
// params: [18,"minor",65,"adult","senior",true,"enabled","disabled"]
```

Without `else_` the result type includes `null`.

### JSON

On a `json` / `jsonb` column, `.at(key)` is `->` (typed from the column's type) and `.text(key)` is `->>`:

```ts
db.selectFrom("users")
  .select(({ users }) => ({ plan: users.meta.at("plan"), planText: users.meta.text("plan") }))
  .where(({ users }) => users.meta.text("plan").eq("pro"))
  .toSQL()
// SELECT "meta"->'plan' AS "plan", "meta"->>'plan' AS "planText" FROM "users" WHERE ("meta"->>'plan' = $1)
// params: ["pro"]
```

On SQL Server `.at()` and `.text()` read through `OPENJSON`, which makes them a subquery there: they cannot stand in GROUP BY, in an aggregate or in `returning()`. Read the value in a derived table first.

`jsonValue`, `jsonQuery`, `jsonExists`, `jsonBuildObject` and `toJson` are functions; [Where the functions exist](#where-the-functions-exist) says on which database.

These work on a `jsonb` column of PostgreSQL. `jsonContains` is also in `sumak/mysql`, where `JSON_CONTAINS` looks inside array elements too.

| Function                                                                           | Operator                  |
| ---------------------------------------------------------------------------------- | ------------------------- |
| `jsonContains(doc, value)`, `jsonContainedBy(doc, value)`                          | `@>`, `<@`                |
| `jsonHasKey(doc, key)`, `jsonHasAnyKey(doc, keys)`, `jsonHasAllKeys(doc, keys)`    | `?`, `?\|`, `?&`          |
| `jsonConcat(doc, value)`, `jsonSet(doc, path, value)`, `jsonDeletePath(doc, path)` | `\|\|`, `jsonb_set`, `#-` |

```ts
import { jsonContains } from "sumak/pg"

db.selectFrom("users")
  .select("id")
  .where(({ users }) => jsonContains(users.meta, { plan: "pro" }))
  .toSQL()
// SELECT "id" FROM "users" WHERE ("meta" @> $1::jsonb)
// params: ["{\"plan\":\"pro\"}"]
```

### Arrays (PostgreSQL)

```ts
import { array, anyOf } from "sumak/pg"

db.selectFrom("users")
  .select("id")
  .where(({ users }) => users.id.eq(anyOf(array([1, 2, 3]))))
  .toSQL()
// SELECT "id" FROM "users" WHERE ("id" = ANY (ARRAY[$1, $2, $3]))
// params: [1,2,3]
```

`array`, `arrayContains`, `arrayContainedBy`, `arrayOverlaps`, `arrayAppend`, `arrayPrepend`, `arrayCat`, `arrayLength`, `arrayPosition`, `arrayPositions`, `arrayRemove`, `arrayReplace`, `arrayToString`, and `unnest` are exported from `sumak/pg` only; `anyOf` and `allOf` are also in `sumak/mysql` and `sumak/mssql`.

For [pgvector](https://github.com/pgvector/pgvector), `l2Distance` (`<->`), `cosineDistance` (`<=>`), `negativeInnerProduct` (`<#>`) and `l1Distance` (`<+>`) take a `vector` column and an array: `.orderBy(({ docs }) => l2Distance(docs.embedding, [1, 2, 3]))` prints `ORDER BY ("embedding" <-> $1::vector) ASC`.

## Functions

About 145 SQL functions, each defined once. They accept an expression or a plain value (bound as a parameter) and return an `Expression` with a null-aware type: `sum` is `number | null`, `count` is `number`, `upper(x)` is null only when `x` can be.

**Functions are exported per dialect**, from `sumak/pg`, `sumak/mysql`, `sumak/sqlite` and `sumak/mssql`. A function a database lacks is not exported from its entry, so using it is an import error; where a function exists but a form of it does not, the printer throws `UnsupportedDialectFeatureError` when the query is compiled. Nothing is printed that the database cannot run.

```ts
import { count, sum, avg, min, max } from "sumak/pg"

db.selectFrom("posts")
  .select(({ posts }) => ({ n: count(), total: sum(posts.views), best: max(posts.views) }))
  .toSQL()
// SELECT COUNT(*) AS "n", SUM("views") AS "total", MAX("views") AS "best" FROM "posts"
```

### Aggregates

`count`, `sum`, `avg`, `min`, `max`, `anyValue`, `stringAgg`, `arrayAgg`, `jsonAgg`, `percentileCont`, `percentileDisc`, `stddev`, `variance` (and the `Samp` / `Pop` forms), `corr`, `covarPop`, `covarSamp`, `regr*`, `bitAnd`, `bitOr`, `boolAnd`, `boolOr`. `stddev` and `variance` are the **sample** forms on every database.

Aggregate options are methods: `count(x, { distinct: true })`, `.filter(condition)`, `.orderBy(...)` and `.withinGroup(...)`. `.filter()` works on every database: MySQL, MariaDB and SQL Server get `COUNT(CASE WHEN … THEN 1 END)`, and throw for a JSON or bit aggregate.

A `stringAgg` is not cut at the server's default length: on MySQL the statement carries a `SET_VAR(group_concat_max_len=…)` hint, on MariaDB it starts with `SET STATEMENT`.

```ts
import { count, stringAgg, percentileCont } from "sumak/pg"

db.selectFrom("users")
  .select(({ users }) => ({
    distinctAges: count(users.age, { distinct: true }),
    adults: count().filter(users.age.gte(18)),
    names: stringAgg(users.name, ", ").orderBy(users.name.asc()),
    medianAge: percentileCont(0.5).withinGroup(users.age.asc()),
  }))
  .toSQL()
// SELECT COUNT(DISTINCT "age") AS "distinctAges", COUNT(*) FILTER (WHERE ("age" >= $1)) AS "adults", STRING_AGG("name", ', ' ORDER BY "name" ASC) AS "names", PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY "age" ASC) AS "medianAge" FROM "users"
// params: [18]
```

### Window functions

`rowNumber`, `rank`, `denseRank`, `ntile`, `lag`, `lead`, `firstValue`, `lastValue`, `nthValue`, and every aggregate, become window functions with `.over(...)`. A window is `{ partitionBy, orderBy, frame }`, or the name of one declared with `.window(name, spec)`. `.ignoreNulls()` before `.over()` on `lag`, `lead`, `firstValue`, `lastValue` and `nthValue` needs `pgDialect({ version: 19 })` or `mssqlDialect({ version: 2022 })`.

```ts
import { rowNumber, rank, lag, sum } from "sumak/pg"

db.selectFrom("posts")
  .select(({ posts }) => ({
    id: posts.id,
    rn: rowNumber().over({ partitionBy: [posts.userId], orderBy: [posts.views.desc()] }),
    previous: lag(posts.views, 1).over({ orderBy: [posts.id] }),
    running: sum(posts.views).over("w"),
  }))
  .window("w", ({ posts }) => ({ orderBy: [posts.id] }))
  .toSQL()
// SELECT "id" AS "id", ROW_NUMBER() OVER (PARTITION BY "userId" ORDER BY "views" DESC) AS "rn", LAG("views", 1) OVER (ORDER BY "id" ASC) AS "previous", SUM("views") OVER "w" AS "running" FROM "posts" WINDOW "w" AS (ORDER BY "id" ASC)
```

### String

`upper`, `lower`, `concat`, `concatWs` (skips NULL), `substring`, `left`, `right`, `lpad`, `rpad`, `repeat`, `trim`, `ltrim`, `rtrim`, `length`, `replace`, `position`, `overlay`, `reverse`, `regexpReplace`, `regexpLike`, `regexpMatches`, `regexpSubstr`. `length()` counts characters on every database (SQL Server's `LEN` ignores trailing spaces).

```ts
import { upper, concat, substring, length } from "sumak/pg"

db.selectFrom("users")
  .select(({ users }) => ({
    shout: upper(users.name),
    full: concat(users.name, " <", users.email, ">"),
    initial: substring(users.name, 1, 1),
    size: length(users.email),
  }))
  .toSQL()
// SELECT UPPER("name") AS "shout", CONCAT("name", $1, "email", $2) AS "full", SUBSTRING("name", 1, 1) AS "initial", LENGTH("email") AS "size" FROM "users"
// params: [" <",">"]
```

### Numeric

`abs`, `round`, `trunc`, `ceil`, `floor`, `power`, `sqrt`, `ln`, `log` (base 10), `exp`, `sign`, `pi`, `degrees`, `radians`, `sin`, `cos`, `tan`, `atan2`, `random` (from 0 up to 1), `greatest`, `least`. On SQL Server `greatest` and `least` need `mssqlDialect({ version: 2022 })`.

```ts
import { round, greatest } from "sumak/pg"

db.selectFrom("posts")
  .select(({ posts }) => ({ avgViews: round(posts.views, 1), top: greatest(posts.views, 10) }))
  .toSQL()
// SELECT ROUND("views"::numeric, 1)::float8 AS "avgViews", GREATEST("views", $1) AS "top" FROM "posts"
// params: [10]
```

On PostgreSQL `round(x, n)` and `trunc(x, n)` return a `float8`. A numeric with more digits than that holds needs `sql`.

### Conditional

```ts
import { coalesce, nullif } from "sumak/pg"

db.selectFrom("users")
  .select(({ users }) => ({
    age: coalesce(users.age, 0), // number: one argument cannot be null
    other: nullif(users.name, "unknown"),
  }))
  .toSQL()
// SELECT COALESCE("age", $1) AS "age", NULLIF("name", $2) AS "other" FROM "users"
// params: [0,"unknown"]
```

### Date and time

`now`, `currentTimestamp`, `extract`, `dateTrunc`, `age`, `dateAdd`, `dateSub`, `dateDiff`. `dateDiff(unit, start, end)` takes `"day"`, `"month"` or `"year"` and counts the calendar boundaries crossed: from 2024-12-31 to 2025-01-01 is one day, one month and one year.

```ts
import { extract, dateAdd, now } from "sumak/pg"

db.selectFrom("users")
  .select({ year: extract("year", now()), tomorrow: dateAdd(now(), 1, "day") })
  .toSQL()
// SELECT EXTRACT(YEAR FROM NOW()) AS "year", (NOW() + INTERVAL '1 days') AS "tomorrow" FROM "users"
```

### Your own function call

`sqlFn(name, ...args)` calls a function by name with parameterized arguments; the name must be a plain identifier. `unsafeSqlFn` skips that check: never pass user input. A function that a `defineSchema` declares is typed: `db.fn.priceWithTax({ net: posts.price })` (see [Functions and Triggers](#functions-and-triggers)).

## Subqueries

### EXISTS / NOT EXISTS

```ts
import { exists, notExists } from "sumak"

db.selectFrom("users")
  .select("id")
  .where(({ users }) =>
    exists(
      db
        .selectFrom("posts")
        .select("id")
        .where(({ posts }) => posts.userId.eq(users.id)),
    ),
  )
  .toSQL()
// SELECT "id" FROM "users" WHERE (EXISTS (SELECT "id" FROM "posts" WHERE ("userId" = "users"."id")))

db.selectFrom("users")
  .select("id")
  .where(({ users }) =>
    notExists(
      db
        .selectFrom("posts")
        .select("id")
        .where(({ posts }) => posts.userId.eq(users.id)),
    ),
  )
  .toSQL()
// SELECT "id" FROM "users" WHERE (NOT EXISTS (SELECT "id" FROM "posts" WHERE ("userId" = "users"."id")))
```

An inner query may read the tables of the outer one, as `users` above.

### IN subquery

The subquery selects one column of the same type.

```ts
db.selectFrom("users")
  .select("id")
  .where(({ users }) => users.id.in(db.selectFrom("posts").select("userId")))
  .toSQL()
// SELECT "id" FROM "users" WHERE ("id" IN (SELECT "userId" FROM "posts"))
```

### Scalar subquery

`scalar(query)` is a one-column SELECT used as a value. It is nullable.

```ts
import { scalar } from "sumak"
import { count } from "sumak/pg"

db.selectFrom("users")
  .select(({ users }) => ({
    id: users.id,
    posts: scalar(
      db
        .selectFrom("posts")
        .select({ n: count() })
        .where(({ posts }) => posts.userId.eq(users.id)),
    ),
  }))
  .toSQL()
// SELECT "id" AS "id", (SELECT COUNT(*) AS "n" FROM "posts" WHERE ("userId" = "users"."id")) AS "posts" FROM "users"
```

### Derived tables (subquery in FROM)

`.as(alias)` turns a query into a source for `selectFrom` and the joins.

```ts
const popular = db
  .selectFrom("posts")
  .select("userId", "views")
  .where(({ posts }) => posts.views.gt(100))
  .as("popular")

db.selectFrom(popular).select("userId").toSQL()
// SELECT "userId" FROM (SELECT "userId", "views" FROM "posts" WHERE ("views" > $1)) AS "popular"
// params: [100]
```

## Set Operations

`union`, `unionAll`, `intersect`, `intersectAll`, `except`, `exceptAll`. The two queries must select the same columns; a mismatch is a type error.

```ts
db.selectFrom("users")
  .select("id")
  .union(db.selectFrom("posts").select(({ posts }) => ({ id: posts.userId })))
  .toSQL()
// SELECT "id" FROM "users" UNION SELECT "userId" AS "id" FROM "posts"
```

A chain keeps the grouping you wrote. `a.union(b).intersect(c)` is `(a UNION b) INTERSECT c`, and the printer adds parentheses where the operator changes, because SQL reads a bare `INTERSECT` before `UNION`:

```ts
db.selectFrom("users")
  .select("id")
  .union(db.selectFrom("posts").select(({ posts }) => ({ id: posts.userId })))
  .intersect(db.selectFrom("users").select("id"))
  .toSQL()
// (SELECT "id" FROM "users" UNION SELECT "userId" AS "id" FROM "posts") INTERSECT SELECT "id" FROM "users"
```

SQLite refuses parenthesised operands, so there the left side is a derived table: `SELECT * FROM (… UNION …) INTERSECT …`.

- An operand with its own `WITH` prints valid SQL: its CTEs move into the leading `WITH`. Two operands that define one name differently, or a moved name that would hide a table another operand reads, throw.
- `intersectAll` and `exceptAll` are typed for PostgreSQL and MySQL only, and the printer refuses them elsewhere.
- SQL Server refuses an operand that has `ORDER BY` without `TOP` or `OFFSET`. Order the whole result instead.

## CTEs (WITH)

`db.with(name, query)` makes the CTE a typed source. `withRecursive(name, seed, step)` takes the seed query and a step that selects from the CTE itself.

```ts
db.with(
  "active",
  db
    .selectFrom("users")
    .select("id", "name")
    .where(({ users }) => users.active.eq(true)),
)
  .selectFrom("active")
  .select("name")
  .toSQL()
// WITH "active" AS (SELECT "id", "name" FROM "users" WHERE ("active" = $1)) SELECT "name" FROM "active"
// params: [true]

db.withRecursive(
  "chain",
  db
    .selectFrom("users")
    .select(({ users }) => ({ id: users.id }))
    .where(({ users }) => users.id.eq(1)),
  (q) =>
    q
      .selectFrom("users")
      .innerJoin("chain", ({ users, chain }) => users.managerId.eq(chain.id))
      .select(({ users }) => ({ id: users.id })),
)
  .selectFrom("chain")
  .select("id")
  .toSQL()
// WITH RECURSIVE "chain" AS (SELECT "id" AS "id" FROM "users" WHERE ("id" = $1) UNION ALL SELECT "users"."id" AS "id" FROM "users" INNER JOIN "chain" ON ("users"."managerId" = "chain"."id")) SELECT "id" FROM "chain"
// params: [1]
```

The last argument of `with` takes `materialized` and `columns`, that of `withRecursive` also `search` and `cycle`:

```ts
db.with(
  "active",
  db
    .selectFrom("users")
    .select("id")
    .where(({ users }) => users.active.eq(true)),
  { materialized: true, columns: ["id"] },
)
  .selectFrom("active")
  .select("id")
  .toSQL()
// WITH "active" ("id") AS MATERIALIZED (SELECT "id" FROM "users" WHERE ("active" = $1)) SELECT "id" FROM "active"
// params: [true]

db.withRecursive(
  "chain",
  db.selectFrom("users").select("id"),
  (q) =>
    q
      .selectFrom("users")
      .innerJoin("chain", ({ users, chain }) => users.managerId.eq(chain.id))
      .select(({ users }) => ({ id: users.id })),
  {
    search: { by: ["id"], order: "depth", set: "ord" },
    cycle: { columns: ["id"], set: "is_cycle", using: "path" },
  },
)
  .selectFrom("chain")
  .select("id", "is_cycle")
  .orderBy("ord")
  .toSQL()
// WITH RECURSIVE "chain" AS (SELECT "id" FROM "users" UNION ALL SELECT "users"."id" AS "id" FROM "users" INNER JOIN "chain" ON ("users"."managerId" = "chain"."id")) SEARCH DEPTH FIRST BY "id" SET "ord" CYCLE "id" SET "is_cycle" USING "path" SELECT "id", "is_cycle" FROM "chain" ORDER BY "ord" ASC
```

- `materialized` is PostgreSQL and SQLite; `false` prints `NOT MATERIALIZED`. `search` and `cycle` are PostgreSQL only.
- `columns` is a check, not a rename: it has to be the columns the query returns, in order.

## Conditional / Dynamic Queries

### `$if()` — conditional clause

`$if(condition, apply)` applies the change only when the condition holds. Columns it adds to the row are optional, because the condition may be false. A change that adds a source (a join) is a type error, since callbacks after it could not know the scope. `insertInto`, `update`, `deleteFrom` and `mergeInto` have `$if` too; there the change must keep the returned row, so call `returning()` outside it.

```ts
function listUsers(filter: { active?: boolean; minAge?: number }) {
  return db
    .selectFrom("users")
    .select("id", "name")
    .$if(filter.active !== undefined, (q) =>
      q.where(({ users }) => users.active.eq(filter.active!)),
    )
    .$if(filter.minAge !== undefined, (q) => q.where(({ users }) => users.age.gte(filter.minAge!)))
}

listUsers({ active: true }).toSQL()
// SELECT "id", "name" FROM "users" WHERE ("active" = $1)
// params: [true]
```

### `$call()` — reusable query fragments

```ts
const base = db.selectFrom("posts").select("id", "title")
const published = (q: typeof base) => q.where(({ posts }) => posts.published.eq(true))

base.$call(published).toSQL()
// SELECT "id", "title" FROM "posts" WHERE ("published" = $1)
// params: [true]
```

### `clear*()` — reset clauses

`clearWhere()`, `clearOrderBy()`, `clearLimit()`, `clearOffset()`, `clearGroupBy()`, `clearHaving()` and `clearSelect()` remove a clause so a base query can be reused.

```ts
db.selectFrom("users")
  .select("id")
  .where(({ users }) => users.active.eq(true))
  .orderBy("id")
  .clearWhere()
  .toSQL()
// SELECT "id" FROM "users" ORDER BY "id" ASC
```

## Pagination

### By page number

```ts norun
const { rows, total, pageCount } = await db
  .selectFrom("users")
  .select("id", "name")
  .where(({ users }) => users.active.eq(true))
  .orderBy("id")
  .paginate({ page: 2, pageSize: 20 })
// SELECT "id", "name" FROM "users" WHERE ("active" = $1) ORDER BY "id" ASC LIMIT $2 OFFSET $3
// SELECT COUNT(*) AS "sumak_total" FROM "users" WHERE ("active" = $1)
```

These are two statements, not one snapshot: use a transaction when the two must agree. SQL Server needs an `orderBy()`.

### By cursor

`.cursor(keys, { limit }).page()` returns the rows with an opaque cursor for each end:

<!-- docs:setup
const secret = "a secret of at least 32 characters"
-->

```ts norun
const list = db
  .selectFrom("users")
  .select("name")
  .cursor(({ users }) => [users.name.desc(), users.id], { limit: 20 })

const first = await list.page({ secret })
// SELECT "name", "name" AS "sumak_c0", "id" AS "sumak_c1" FROM "users" ORDER BY "name" DESC, "id" ASC LIMIT $1
const next = await list.page({ after: first.endCursor, secret })
const back = await list.page({ before: next.startCursor, secret })
// each: { rows, hasNext, hasPrev, startCursor, endCursor }
```

- The keys are `.notNull()` columns of the FROM table and include its primary key or a unique constraint. JSON, bytes, arrays, vectors and intervals cannot be keys, nor a column that `dataMasking` masks.
- `secret` signs the cursor. Without it a reader can change the cursor; with it a reader can still read the keys.
- A cursor that is damaged, signed with another secret or made for another ordering throws `InvalidCursorError` before a statement runs: answer it with a 400. `after: null` is the first page.
- It does not combine with `distinct`, grouping, aggregates, a set operation, or a RIGHT or FULL join. A join that repeats a row of the FROM table can lose rows between pages.

### By key values

`cursor(by, { after | before, limit })` pages on the ordering keys. It adds the keyset condition, the ordering and the limit. Several keys expand to `a > ? OR (a = ? AND b > ?)`, which every database accepts. The values are typed by the keys and cannot be null. Give `after` or `before`, not both.

`cursor` owns the ordering: it throws after `orderBy()`, so put the ordering in the keys. A `before` page is read in reverse order and its rows come back in the order of an `after` page.

```ts
// First page
db.selectFrom("users")
  .select("id", "name")
  .cursor(({ users }) => users.id, { limit: 20 })
  .toSQL()
// SELECT "id", "name" FROM "users" ORDER BY "id" ASC LIMIT $1
// params: [20]

// Next page, after the last id seen
db.selectFrom("users")
  .select("id", "name")
  .where(({ users }) => users.active.eq(true))
  .cursor(({ users }) => users.id, { after: 41, limit: 20 })
  .toSQL()
// SELECT "id", "name" FROM "users" WHERE (("active" = $1) AND ("id" > $2)) ORDER BY "id" ASC LIMIT $3
// params: [true,41,20]

// Two keys: descending views, then id
db.selectFrom("posts")
  .select("id", "title")
  .cursor(({ posts }) => [posts.views.desc(), posts.id], { after: [100, 7], limit: 20 })
  .toSQL()
// SELECT "id", "title" FROM "posts" WHERE (("views" < $1) OR (("views" = $2) AND ("id" > $3))) ORDER BY "views" DESC, "id" ASC LIMIT $4
// params: [100,100,7,20]

// The page before id 41; rows are returned in ascending order when the query runs
db.selectFrom("users")
  .select("id", "name")
  .cursor(({ users }) => users.id, { before: 41, limit: 20 })
  .toSQL()
// SELECT "id", "name" FROM "users" WHERE ("id" < $1) ORDER BY "id" DESC LIMIT $2
// params: [41,20]
```

## Raw SQL

### `sql` tagged template

An interpolated value is bound as a parameter. An interpolated expression is embedded where it stands: a column, a function, a condition, a subquery through `scalar()`, or another `sql`. `undefined` and a function throw `InvalidArgumentError`. `sql` returns an `Expression`, so it works in `select`, `where` and everywhere else. The type argument is the type you claim for the result.

```ts
import { sql } from "sumak"

db.selectFrom("users")
  .select(({ users }) => ({ id: users.id, today: sql<string>`CURRENT_DATE` }))
  .where(({ users }) => sql<boolean>`lower(${users.name}) = ${"alice"}`)
  .toSQL()
// SELECT "id" AS "id", CURRENT_DATE AS "today" FROM "users" WHERE lower("users"."name") = $1
// params: ["alice"]

// Identifiers and tables, quoted for the dialect
db.selectFrom("users")
  .select({ id: sql<number>`${sql.ref("id")}` })
  .toSQL()
// SELECT "id" AS "id" FROM "users"
```

| Helper                                              | Prints                                                                                     |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `sql.ref(name, table?)`, `sql.table(name, schema?)` | a quoted identifier; `sql.ref` takes schema keys                                           |
| `sql.id("users", "name")`                           | `"users"."name"`, one to three **database** names                                          |
| `sql.lit(value)`                                    | a literal in the text                                                                      |
| `sql.list([1, 2])`                                  | `($1, $2)`; an empty list throws                                                           |
| `sql.join(parts, separator?)`                       | the expressions in `parts`, separated by `, ` or by `separator`, which is a `sql` template |
| `sql.json(value)`                                   | `$1::jsonb` on PostgreSQL, a placeholder elsewhere                                         |
| `sql.array(values, type?)`                          | `$1` or `$1::text[]`, PostgreSQL only                                                      |

A raw predicate is printed in parentheses next to AND and after NOT, so an `OR` inside it cannot widen the filter around it.

### A whole statement: `db.raw`

`db.raw` takes a template for a complete statement. Values are parameters, and it runs through the same plugins and hooks. It has `toSQL`, `many`, `one`, `first` and `exec`. Its rows are returned as the driver gave them: there is no schema to decode them with.

```ts
db.raw`SELECT * FROM users WHERE id = ${1}`.toSQL()
// SELECT * FROM users WHERE id = $1
// params: [1]
```

### Parameters

A parameter is `null`, a boolean, a finite number, a bigint, a string, a valid `Date` or a `Uint8Array`. A bigint is sent as its decimal string. A value bound against a column goes through the column's codec first (a `Date` is UTC text, a boolean is `1` or `0` on SQLite, an object for a json column is JSON text); a value with no column behind it (`val()`, a `sql` template) is encoded by its type. Anything else throws when the query is compiled, because a driver may read an object or an array as SQL text (older mysql2 versions expand an object into SQL fragments).

- **JSON.** `sql.json(value)` binds JSON text. A json column in `values()` and `set()` takes the object directly, also bound as JSON text.
- **PostgreSQL arrays.** `sql.array(values)`. The arguments of array functions are wrapped for you. On the other databases it throws.
- **A query is not a value.** Passing one to `eq()` throws and points to `scalar()`.
- `NaN`, `Infinity` and an invalid `Date` throw.

```ts
import { sql } from "sumak"

db.selectFrom("users")
  .select("id")
  .where(({ users }) => sql<boolean>`${users.meta} = ${sql.json({ plan: "pro" })}`)
  .toSQL()
// SELECT "id" FROM "users" WHERE "users"."meta" = $1::jsonb
// params: ["{\"plan\":\"pro\"}"]

db.selectFrom("users")
  .select("id")
  .where(({ users }) => sql<boolean>`${users.id} = ANY(${sql.array([1, 2, 3])})`)
  .toSQL()
// SELECT "id" FROM "users" WHERE "users"."id" = ANY($1)
// params: [[1,2,3]]
```

### Reading the SQL

`.toSQL({ pretty: true })` puts each clause on its own line, with the same parameters. `.toDebugSQL()` writes the values into the text, for a database console:

```ts
db.selectFrom("users")
  .select("id")
  .where(({ users }) => users.name.eq("O'Brien"))
  .toDebugSQL()
// SELECT "id" FROM "users" WHERE ("name" = 'O''Brien')
```

Never run or log the debug text in an application: it holds the values.

### `sql.unsafe()` and `unsafeSqlFn()` escape hatches

> [!WARNING]
> `sql.unsafe(text)` puts its argument into the SQL with **no validation and no parameterization**. Never pass user input: it is a SQL injection vector. Use it for constant text (SQL keywords, column lists, `ARRAY[...]` literals). For a function call with parameterized arguments, `sqlFn(name, ...args)` only lets you choose the function name, and `unsafeSqlFn` skips even the name check.

```ts
import { sql } from "sumak"

const ordering = "lower(name)" // constant text only

db.selectFrom("users")
  .select("id")
  .orderBy(() => sql.unsafe(ordering))
  .toSQL()
// SELECT "id" FROM "users" ORDER BY lower(name) ASC
```

To find every place raw SQL enters a codebase, scan the AST in CI with `findRawNodes(node)` / `hasRawNodes(node)` (both take the node from `.build()`), or install `setUnsafeWarnHandler(handler)` in development to be told when `unsafeSqlFn` runs.

## SQL files

Write a query in a `.sql` file and import it. `tsc` checks the statement against the schema and gives its parameters and rows a type, on PostgreSQL, SQLite, MySQL, MariaDB and SQL Server. No file is generated.

It needs TypeScript 7.1 and Node 22.15; [older TypeScript](#below-typescript-71) uses a command. On PostgreSQL also add `@electric-sql/pglite` 0.6.3 or newer (PostgreSQL 19) to `devDependencies`. Put this in `tsconfig.json`:

```json
{
  "contentMappers": [
    { "package": "sumak", "extensions": [".sql"], "options": { "schema": "./src/schema.ts" } }
  ]
}
```

```bash
tsc --runExternalCode
```

The flag allows TypeScript to run sumak; an editor asks for the same permission in the settings of its TypeScript server. The options:

| Option    | Default                | What it is                                                                                                              |
| --------- | ---------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `schema`  | required               | The module that exports the `defineSchema()` value as `schema` or by default, or [a SQL file](#a-schema-written-in-sql) |
| `dialect` | `"pg"`                 | `"pg"`, `"sqlite"`, `"mysql"` or `"mssql"`                                                                              |
| `flavor`  | `"mysql"`              | `"mariadb"` for MariaDB, with the dialect `"mysql"`                                                                     |
| `url`     | required on a server   | The name of an environment variable, for [MySQL, MariaDB and SQL Server](#mysql-mariadb-and-sql-server)                 |
| `cache`   | `sumak.sql-cache.json` | Where the answers of that server are kept                                                                               |

Node loads the schema module, so its relative imports need a file extension and `paths` do not work. On PostgreSQL a schema that needs an extension (`citext`, `vector`) is refused.

A file holds one statement: `SELECT`, `VALUES`, `WITH`, `INSERT`, `UPDATE`, `DELETE` or `MERGE`. `:name` is a parameter:

```sql
-- src/top-spenders.sql
SELECT u.id, u.name, sum(o.total) AS spent
FROM users u
JOIN orders o ON o.user_id = u.id
WHERE u.active = :active AND o.year > :since
GROUP BY u.id, u.name
ORDER BY spent DESC
```

Its default export takes `db`, or the `trx` of a transaction, and the parameters. The result has `.many()`, `.one()`, `.first()`, `.exec()` and `.toSQL()`:

<!-- docs:file top-spenders.sql.d.ts
import type { SqlFile } from "sumak/sql"

declare const topSpenders: SqlFile<
  { active: boolean; since: number },
  { id: number; name: string; spent: bigint | null },
  "pg"
>
export default topSpenders
-->

```ts norun
import topSpenders from "./top-spenders.sql"

const rows = await topSpenders(db, { active: true, since: 2020 }).many()
// { id: number; name: string; spent: bigint | null }[]
```

On PostgreSQL this sends the statement with `$1` and `$2` in place of the names. `tsc` checks files; to run them see [Running SQL files](#running-sql-files).

An unknown table or column is an error at its place in the `.sql` file. Go to definition and find references work from both files.

### Types of columns and parameters

A column of the schema keeps its type. Any other column has the type of its database type: `int8` is `bigint`, `numeric` is `string`, a timestamp is `Date`. A column is nullable unless it is proven never to be null. PostgreSQL proves the most; on the others that is a NOT NULL column in a simple query, `count()`, a literal, and `coalesce()` with a literal at the end. To say it yourself, end the alias with `!` (never null) or `?` (can be null):

```sql
SELECT sum(total) AS "spent!" FROM orders
```

The row has the key `spent`, and a null in it throws `ResultDecodeError`.

Comment lines before the statement declare what cannot be inferred, or a narrower type:

| Line                          | Meaning                                                                           |
| ----------------------------- | --------------------------------------------------------------------------------- |
| `-- @param name type [null]`  | the type of a parameter                                                           |
| `-- @column name type [null]` | the type of a result column                                                       |
| `-- @unscoped reason`         | the file may read tables of `multiTenant`, `caslAuthz` or `softDelete`, see below |

A type is `table.column` or one of `boolean`, `number`, `bigint`, `numeric`, `string`, `date`, `timestamp`, `bytes`, `json` and `uuid`, each with an optional `[]` on PostgreSQL. What you must declare depends on the database:

| Database       | A parameter                     | A result that is no column of a table |
| -------------- | ------------------------------- | ------------------------------------- |
| PostgreSQL     | inferred, rarely `-- @param`    | inferred                              |
| SQLite         | `-- @param`                     | `-- @column`                          |
| MySQL, MariaDB | `-- @param`                     | inferred                              |
| SQL Server     | inferred, sometimes `-- @param` | inferred                              |

The error names the line to write. `-- @column total number` also reads a `bigint` or `numeric` result as a number.

### SQLite

Set `"dialect": "sqlite"`. The files are checked in memory with `node:sqlite`, which needs Node 24.10 or newer:

```sql
-- @param active users.active
-- @column total number
SELECT id, name, count(*) OVER () AS total
FROM users
WHERE active = :active
```

### MySQL, MariaDB and SQL Server

These are checked on a server you name, with `mysql2` or `mssql` in `devDependencies`:

```json
{
  "contentMappers": [
    {
      "package": "sumak",
      "extensions": [".sql"],
      "options": {
        "schema": "./src/schema.ts",
        "dialect": "mysql",
        "flavor": "mariadb",
        "url": "DESCRIBE_DATABASE_URL"
      }
    }
  ]
}
```

```bash
export DESCRIBE_DATABASE_URL="mysql://root:pw@localhost:3306"
export DESCRIBE_DATABASE_URL="mssql://sa:pw@localhost:1433?encrypt=false&trustServerCertificate=true"
```

- `url` is the name of the variable, never the address.
- Use a development server and a user that may create databases. sumak makes a database `sumak_describe_…` with empty tables, and another one when the schema changes. You can drop them at any time.
- No statement of your files is run.
- MySQL needs no setting. MariaDB has to record its locks, which say what tables a statement uses:

```ini
[mysqld]
performance_schema=ON
performance-schema-instrument='wait/lock/metadata/sql/mdl=ON'
```

**In CI no server is needed.** The answers are kept in `sumak.sql-cache.json` beside the tsconfig. Commit it: where the variable is not set, the types come from it, and a statement that is not in it is an error. It holds types and table names, not your SQL.

### Running SQL files

The program needs something that turns the import into a query:

| Where                | How                                                            |
| -------------------- | -------------------------------------------------------------- |
| Node                 | `node --import sumak/sql/register src/main.ts`                 |
| Bun                  | `bun --preload sumak/sql/register src/main.ts`                 |
| Vite, Rolldown       | `viteSqlFiles()`, `rolldownSqlFiles()` from `sumak/sql/plugin` |
| esbuild, `Bun.build` | `esbuildSqlFiles()`, `bunSqlFiles()` from `sumak/sql/plugin`   |
| Cloudflare Workers   | `viteSqlFiles()` next to the Cloudflare plugin for Vite        |
| The output of `tsc`  | [`sumak sql build`](#building-with-tsc)                        |

For Deno 2.1 or newer, put `import "sumak/sql/register"` in a file `preload.mjs` and run `deno run --allow-all --preload ./preload.mjs src/main.ts`.

```ts norun
// vite.config.ts
import { viteSqlFiles } from "sumak/sql/plugin"
import { defineConfig } from "vite"

export default defineConfig({ plugins: [viteSqlFiles()] })
```

- `sumak/sql/register` checks each file when the program loads it, so it needs the same packages and server as `tsc`, but not TypeScript. Use it in development and tests, and a plugin or `sumak sql build` in production: their output holds the finished statement.
- All of them read `tsconfig.json` in the working directory. The option `tsconfig` of a plugin and the variable `SUMAK_TSCONFIG` of the preload name another one.

> [!WARNING]
> Bun without the preload, and Wrangler without Vite, import a `.sql` file as a string.

### Building with tsc

`sumak sql build` writes a module such as `top-spenders.sql.js` into `outDir`, beside the output of `tsc`:

```bash
tsc --runExternalCode
sumak sql build
```

The tsconfig makes `tsc` write the import as `./top-spenders.sql.js`:

```json
{
  "compilerOptions": {
    "outDir": "dist",
    "rootDir": "src",
    "rewriteRelativeImportExtensions": true
  },
  "contentMappers": [
    {
      "package": "sumak",
      "extensions": [".sql"],
      "outputExtensions": { ".sql": ".sql.js" },
      "options": { "schema": "./src/schema.ts" }
    }
  ]
}
```

### Below TypeScript 7.1

TypeScript 5.9 to 7.0 reads the types from files that `sumak sql types` writes. Set `"allowArbitraryExtensions": true` in `compilerOptions`, keep the `contentMappers` entry, and commit the files:

| Command                   | What it does                                                                                |
| ------------------------- | ------------------------------------------------------------------------------------------- |
| `sumak sql types`         | Writes `top-spenders.d.sql.ts` beside `top-spenders.sql`, and removes one that is left over |
| `sumak sql types --check` | Writes nothing; exits 2 when a file is missing, stale or left over                          |
| `sumak sql check`         | Reports the errors of every SQL file as `file:line:column: message`                         |
| `sumak sql build`         | Writes the modules, see [Building with tsc](#building-with-tsc)                             |

An error in a SQL file makes each of them exit 1. `--tsconfig <path>` names another config, and none of them reads `sumak.config.ts`.

### A schema written in SQL

On PostgreSQL the schema can be the DDL itself, or a dump of it. Set `"schema": "./src/schema.sql"` and import the file as the schema:

<!-- docs:file app-schema.ts
import { defineSchema, serial, text } from "sumak"

export const schema = defineSchema({
  tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
})
-->
<!-- docs:file schema.sql.d.ts
export { schema as default } from "./app-schema"
-->

```ts norun
import { sumak } from "sumak"
import { pgDialect } from "sumak/pg"

import schema from "./schema.sql"

const db = sumak({ dialect: pgDialect(), schema })
```

- The schema is the one `sumak introspect` writes for that database. What DDL cannot say, such as `$type` and `$defaultFn`, needs a schema module.
- `sumak sql types` refuses it: below TypeScript 7.1 write the module with `sumak introspect`.

### SQL files and plugins

A plugin cannot add its filter to a SQL file. When `multiTenant`, `caslAuthz` or `softDelete` lists a table the file uses, also through a view, the call throws `RowScopeError` before anything is sent. The same happens when the file calls a function that can read tables the database does not report. Write the filter yourself and give the reason:

```sql
-- @unscoped the billing report counts every tenant
SELECT count(*) AS invoices FROM invoices
```

A plugin of your own that filters rows names its tables in `rowScope: { plugin, tables }`, and SQL files on them are refused too.

## INSERT

`values` takes one row or an array of rows. Columns that are generated, have a default or are nullable may be left out; the others are required by the type. Rows in one call may omit different optional columns: the gap is filled with `DEFAULT`. `values()`, `set()`, `doUpdate` and MERGE refuse a column the schema does not have and a generated column.

```ts
// One row
db.insertInto("users").values({ name: "Alice", email: "alice@example.com" }).toSQL()
// INSERT INTO "users" ("name", "email") VALUES ($1, $2)
// params: ["Alice","alice@example.com"]

// Several rows
db.insertInto("users")
  .values([
    { name: "Alice", email: "alice@example.com", age: 30 },
    { name: "Bob", email: "bob@example.com" },
  ])
  .toSQL()
// INSERT INTO "users" ("name", "email", "age") VALUES ($1, $2, $3), ($4, $5, DEFAULT)
// params: ["Alice","alice@example.com",30,"Bob","bob@example.com"]

// RETURNING: the row type is what you name
db.insertInto("users")
  .values({ name: "Alice", email: "alice@example.com" })
  .returning("id", "name")
  .toSQL()
// INSERT INTO "users" ("name", "email") VALUES ($1, $2) RETURNING "id", "name"
// params: ["Alice","alice@example.com"]

db.insertInto("users").values({ name: "Alice", email: "alice@example.com" }).returningAll().toSQL()
// INSERT INTO "users" ("name", "email") VALUES ($1, $2) RETURNING *
// params: ["Alice","alice@example.com"]

// INSERT ... SELECT: the columns are checked against the query's row type
db.insertInto("posts")
  .fromSelect(
    ["userId", "title"],
    db.selectFrom("users").select(({ users }) => ({ userId: users.id, title: users.name })),
  )
  .toSQL()
// INSERT INTO "posts" ("userId", "title") SELECT "id" AS "userId", "name" AS "title" FROM "users"
```

`.defaultValues()`, `.orIgnore()` and `.orReplace()` (SQLite), `.overridingSystemValue()` and `.overridingUserValue()` (PostgreSQL) cover the remaining forms. On PostgreSQL, `.values(rows, { strategy: "unnest" })` binds one array per column (`INSERT INTO … SELECT * FROM unnest($1::text[], $2::int4[])`), so the text and the number of parameters are the same for 1 and for 10,000 rows; every row has to give the same columns, as plain values, and an array column throws. Call `.overridingSystemValue()` before `.values()` to give a `generatedAlwaysAsIdentity()` column. `returning`, `returningAll` and the row-returning `many` / `one` / `first` exist where the database has `RETURNING` (PostgreSQL, SQLite) or `OUTPUT` (SQL Server, printed for you). On MySQL they do not compile.

## UPDATE

`set` takes values or a callback that sees the tables. `update` and `deleteFrom` **need `.where()` or `.allRows()`**: without either, `toSQL()` throws, so a forgotten filter cannot touch every row. The check runs on the statement that is about to print, after the plugins. A WHERE that filters nothing, such as ``where(sql`true`)``, counts as none, and a predicate a plugin adds does not count: with `multiTenant`, `update(...).set(...)` alone still throws, and `.allRows()` writes every row of the tenant. `db.softDelete(table)` and `db.restore(table)` follow the same rule.

```ts
db.update("users")
  .set({ active: false })
  .where(({ users }) => users.id.eq(1))
  .toSQL()
// UPDATE "users" SET "active" = $1 WHERE ("id" = $2)
// params: [false,1]

// Reference the row itself
db.update("posts")
  .set(({ posts }) => ({ views: posts.views.add(1) }))
  .where(({ posts }) => posts.id.eq(1))
  .returning("views")
  .toSQL()
// UPDATE "posts" SET "views" = ("views" + $1) WHERE ("id" = $2) RETURNING "views"
// params: [1,1]

// Every row, on purpose
db.update("posts").set({ published: false }).allRows().toSQL()
// UPDATE "posts" SET "published" = $1
// params: [false]
```

### UPDATE ... FROM

`from` takes a table, `db.values()` or a query named with `.as()`, on every database; MySQL and MariaDB get a join. Name the source first; then the callbacks see it. SQLite cannot return a column of the source.

```ts
db.update("posts")
  .from("users")
  .set(({ users }) => ({ title: users.name }))
  .where(({ posts, users }) => posts.userId.eq(users.id))
  .toSQL()
// UPDATE "posts" SET "title" = "users"."name" FROM "users" WHERE ("posts"."userId" = "users"."id")
```

## DELETE

```ts
db.deleteFrom("users")
  .where(({ users }) => users.id.eq(1))
  .toSQL()
// DELETE FROM "users" WHERE ("id" = $1)
// params: [1]

// DELETE ... USING, on every database: a join on MySQL and SQL Server, EXISTS on SQLite
db.deleteFrom("posts")
  .using("users")
  .where(({ posts, users }) => posts.userId.eq(users.id).and(users.active.eq(false)))
  .toSQL()
// DELETE FROM "posts" USING "users" WHERE (("posts"."userId" = "users"."id") AND ("users"."active" = $1))
// params: [false]

// Every row, on purpose
db.deleteFrom("posts").allRows().toSQL()
// DELETE FROM "posts"
```

`orderBy()` and `limit()` on an UPDATE or DELETE work on every database, for example to delete old rows in batches. They do not combine with `from`, `using` or a join.

```ts
db.deleteFrom("posts")
  .where(({ posts }) => posts.published.eq(false))
  .orderBy("id")
  .limit(100)
  .toSQL()
// WITH "sumak_rows" AS MATERIALIZED (SELECT "id" FROM "posts" WHERE ("published" = $1) ORDER BY "id" ASC LIMIT $2 FOR UPDATE) DELETE FROM "posts" WHERE ("id") IN (SELECT "id" FROM "sumak_rows")
// params: [false,100]
```

PostgreSQL needs a primary key in the schema for this. `orderBy()` without `limit()` throws on PostgreSQL and SQL Server.

## ON CONFLICT / Upsert

One method for every database: `onConflict(columns)` then `doNothing()` or `doUpdate(set, where?)`. It prints `ON CONFLICT` on PostgreSQL and SQLite, `ON DUPLICATE KEY UPDATE` on MySQL and a `MERGE … WITH (HOLDLOCK)` on SQL Server. `{ constraint }` is PostgreSQL only. The callback of `doUpdate` sees the table and `excluded`, the row that was not inserted. On MySQL `excluded.name` prints through a row alias; MariaDB has no alias and prints `VALUES(c)`.

```ts
db.insertInto("users")
  .values({ name: "Alice", email: "alice@example.com" })
  .onConflict(["email"])
  .doUpdate(({ excluded }) => ({ name: excluded.name }))
  .toSQL()
// INSERT INTO "users" ("name", "email") VALUES ($1, $2) ON CONFLICT ("email") DO UPDATE SET "name" = "excluded"."name"
// params: ["Alice","alice@example.com"]

db.insertInto("users")
  .values({ name: "Alice", email: "alice@example.com" })
  .onConflict(["email"])
  .doNothing()
  .toSQL()
// INSERT INTO "users" ("name", "email") VALUES ($1, $2) ON CONFLICT ("email") DO NOTHING
// params: ["Alice","alice@example.com"]

// Name a constraint instead of columns (PostgreSQL), and update only some rows
db.insertInto("users")
  .values({ name: "Alice", email: "alice@example.com" })
  .onConflict({ constraint: "users_email_key" })
  .doUpdate(
    ({ excluded }) => ({ name: excluded.name }),
    ({ users }) => users.active.eq(true),
  )
  .toSQL()
// INSERT INTO "users" ("name", "email") VALUES ($1, $2) ON CONFLICT ON CONSTRAINT "users_email_key" DO UPDATE SET "name" = "excluded"."name" WHERE ("users"."active" = $3)
// params: ["Alice","alice@example.com",true]
```

On MySQL the same statement prints the row alias `new` (`new_` when the table is called `new`), and an `INSERT ... SELECT` is read through a derived table named `new` with the target columns as its column list; the source select is not changed. An `INSERT` with no column list keeps `VALUES(c)`.

```sql
INSERT INTO `users` (`name`, `email`) VALUES (?, ?) AS `new`
  ON DUPLICATE KEY UPDATE `name` = `new`.`name`
```

- `onConflict()` without columns, then `doNothing()`, skips a row that breaks any unique key.
- **Partial unique index** (PostgreSQL, SQLite): name its predicate, `onConflict(["email"], { where: ({ users }) => users.active.eq(sql.lit(true)) })`. A bound value matches no index, so write constants with `sql.lit()`.
- **SQL Server.** The conflict columns are a primary key, a unique constraint or an unfiltered unique index in the schema, all NOT NULL and all in the insert; anything else throws. `excluded.c` needs `c` in the insert.

## MERGE (SQL:2003)

`mergeInto(target).using(source, on)`, then any of `whenMatched()`, `whenNotMatched()` and `whenNotMatchedBySource()` (SQL Server). Both sides are typed.

```ts
db.mergeInto("users")
  .using("posts", ({ users, posts }) => users.id.eq(posts.userId))
  .whenMatched()
  .update({ active: true })
  .whenNotMatched()
  .insert(({ posts }) => ({ name: posts.title, email: posts.title }))
  .toSQL()
// MERGE INTO "users" USING "posts" AS "posts" ON ("users"."id" = "posts"."userId") WHEN MATCHED THEN UPDATE SET "active" = $1 WHEN NOT MATCHED THEN INSERT ("name", "email") VALUES ("posts"."title", "posts"."title")
// params: [true]
```

MERGE exists on PostgreSQL (15+) and SQL Server. `mergeInto` does not compile on MySQL and SQLite. `returning` on MERGE needs `MERGE_RETURNING`: SQL Server, and PostgreSQL 17 (`pgDialect({ version: 17 })`).

## Row Locking

```ts
db.selectFrom("users")
  .select("id")
  .where(({ users }) => users.id.eq(1))
  .lock({ mode: "update", skipLocked: true })
  .toSQL()
// SELECT "id" FROM "users" WHERE ("id" = $1) FOR UPDATE SKIP LOCKED
// params: [1]
```

`mode` is `"update"`, `"share"`, `"no_key_update"` or `"key_share"`. `skipLocked` and `noWait` are exclusive; `of` names the tables to lock. A lock lasts until its transaction ends, so use it in `db.transaction()`.

SQL Server has `"update"` and `"share"` as table hints: `FROM [users] WITH (UPDLOCK, ROWLOCK, READPAST)` for the query above. A lock on a derived table, on the nullable side of an outer join, or with DISTINCT, grouping or a set operation throws there. SQL Server, MySQL and MariaDB lock every row the plan reads: index the columns you filter and order by. SQLite has no row locks.

## EXPLAIN

```ts
db.selectFrom("users").select("id").explain().toSQL()
// EXPLAIN SELECT "id" FROM "users"

db.selectFrom("users").select("id").explain({ analyze: true }).toSQL()
// EXPLAIN ANALYZE SELECT "id" FROM "users"

db.selectFrom("users").select("id").explain({ format: "JSON" }).toSQL()
// EXPLAIN (FORMAT JSON) SELECT "id" FROM "users"
```

`explain` is on SELECT, INSERT, UPDATE, DELETE and MERGE builders.

## Dialects

Five databases: PostgreSQL, MySQL, MariaDB, SQLite and SQL Server. MariaDB is the MySQL dialect with `flavor: "mariadb"` (see [Versions and MariaDB](#versions-and-mariadb)). The instance is typed by its dialect, and the same query prints that database's SQL.

```ts
import { sumak } from "sumak"
import { mssqlDialect } from "sumak/mssql"
import { mysqlDialect } from "sumak/mysql"
import { sqliteDialect } from "sumak/sqlite"

const mysqlDb = sumak({ dialect: mysqlDialect(), schema })
const sqliteDb = sumak({ dialect: sqliteDialect(), schema })
const mssqlDb = sumak({ dialect: mssqlDialect(), schema })

db.selectFrom("users")
  .select("id")
  .where(({ users }) => users.id.eq(1))
  .toSQL()
// SELECT "id" FROM "users" WHERE ("id" = $1)
// params: [1]
mysqlDb
  .selectFrom("users")
  .select("id")
  .where(({ users }) => users.id.eq(1))
  .toSQL()
// SELECT `id` FROM `users` WHERE (`id` = ?)
// params: [1]
sqliteDb
  .selectFrom("users")
  .select("id")
  .where(({ users }) => users.id.eq(1))
  .toSQL()
// SELECT "id" FROM "users" WHERE ("id" = ?)
// params: [1]
mssqlDb
  .selectFrom("users")
  .select("id")
  .where(({ users }) => users.id.eq(1))
  .toSQL()
// SELECT [id] FROM [users] WHERE ([id] = @p0)
// params: [1]
```

Each dialect, and the SQL functions that exist on it, is imported from its own entry (`sumak/pg`, `sumak/mysql`, `sumak/sqlite`, `sumak/mssql`), so a bundle holds only the dialect it uses. The later examples that print another database's SQL use `mysqlDb`, `sqliteDb` and `mssqlDb` as defined here.

### What a dialect does not support

The dialect is in the type of the instance, so what a database lacks does not compile there:

- **Statements.** `returning` on MySQL, `mergeInto` on MySQL and SQLite, and `deleteFrom().leftJoin()` on PostgreSQL and SQLite are type errors. The message names the feature and the dialect, for example `RETURNING is not available on mysql`.
- **Functions.** A function a database lacks is not exported from its entry: `import { arrayAgg } from "sumak/mysql"` is an import error.
- **Clauses and forms.** The rest (a `FULL JOIN` on MySQL, `lock()` on SQLite, `materialized` on MySQL, `forSystemTime` outside SQL Server) throws `UnsupportedDialectFeatureError` when the query is compiled. Nothing is printed that the database cannot run.

The feature matrix behind this is public: `FEATURES`, `supportsFeature(dialect, feature)`, `assertFeature(dialect, feature)` and `dialectsForFeature(feature)`. Each entry has a `label`, the `dialects` that have it, the first version of each engine (`since`) and a `hint`. `supportsFeature` and `assertFeature` take a dialect value, which knows its version, or a name, which stands for the oldest supported release.

```ts
import { assertFeature, dialectsForFeature, supportsFeature } from "sumak"
import { pgDialect } from "sumak/pg"

supportsFeature("pg", "RETURNING") // true
supportsFeature(pgDialect({ version: 17 }), "MERGE_RETURNING") // true
supportsFeature(pgDialect(), "MERGE_RETURNING") // false: PostgreSQL 15
dialectsForFeature("MERGE_STATEMENT") // ["pg", "mssql"]
assertFeature("mysql", "RETURNING") // throws UnsupportedDialectFeatureError
```

An `UnsupportedDialectFeatureError` names the dialect and version, says what to do instead and where the feature runs, and carries `alternatives` (the dialects that have it) and, when a newer release has it, `since`:

```
RETURNING is not supported in mysql 8.4. Read the row back with a SELECT in the same transaction, or use \`insertId\` on MySQL. Run on pg, mariadb or sqlite.
```

### Versions and MariaDB

A dialect says which server the SQL is for. Set `version` to the oldest server you run. On SQL Server, use the lower of the server version and the database compatibility level. The default is the oldest release sumak supports: PostgreSQL 15, MySQL 8.4, MariaDB 10.11, SQLite 3.45, SQL Server 2019.

```ts
import { sumak } from "sumak"
import { mssqlDialect } from "sumak/mssql"
import { mysqlDialect } from "sumak/mysql"
import { pgDialect } from "sumak/pg"
import { sqliteDialect } from "sumak/sqlite"

const pg = sumak({ dialect: pgDialect({ version: 17 }), schema })
const maria = sumak({ dialect: mysqlDialect({ flavor: "mariadb", version: "11.4" }), schema })
const lite = sumak({ dialect: sqliteDialect({ version: "3.45" }), schema })
const mssql = sumak({ dialect: mssqlDialect({ version: 2022 }), schema })
```

A feature newer than the version throws `UnsupportedDialectFeatureError` at compile (`RETURNING / OUTPUT on MERGE needs PostgreSQL 17 or later; this dialect is 15.`). A version written as a literal also narrows the types: `returning()` after a `MERGE` compiles on `pgDialect({ version: 17 })` and not on `pgDialect()`. A version unknown, or below the oldest supported, throws `InvalidConfigError`.

`flavor: "mariadb"` makes the MySQL dialect print what MariaDB runs: `RETURNING` on `INSERT` and `DELETE` (on `UPDATE` from 13.0), `LOCK IN SHARE MODE` for a shared lock, a `VALUES` table without `ROW`. What MariaDB lacks (`CAST(… AS JSON)`, `ANY_VALUE`, `LATERAL`, `GROUPING()`, `REGEXP_LIKE`, `EXPLAIN ANALYZE`) throws. MariaDB cuts the result of an aggregate at `max_allowed_packet` without an error, so a statement with `jsonAgg`, `stringAgg` or nested rows also selects that limit as `sumak_packet`, and a result that reached it throws `ResultDecodeError`. sumak takes the column out of the rows; code that runs the text of `.toSQL()` itself sees it and gets no check. A MariaDB `RETURNING` runs through the `sumak/drivers/mysql2` driver, `.one()` and `.many()` included.

`db.dialect.capabilities` is a frozen record of the limits and forms of the database (`maxParameters`, `maxIdentifierLength`, `maxRowsPerValues`, `nativeBoolean`, `returning`, `upsert`, `transactionalDdl`, ...). sumak checks the parameter, row and name limits in it when a statement is compiled (see [Limits](#limits)).

```ts
db.dialect.capabilities.maxParameters // 65535 on PostgreSQL and MySQL, 32766 on SQLite, 2098 on SQL Server
db.dialect.capabilities.nativeBoolean // true on PostgreSQL only
```

### How a dialect prints

The same query is not printed the same everywhere; each printer follows what its parser accepts.

- **String literals.** A backslash is doubled only on MySQL, where it is an escape character. PostgreSQL, SQLite and SQL Server keep it as written. SQL Server literals carry `N`, so non-ASCII text survives. A NUL character throws.
- **JSON keys** are quoted as JSONPath members on MySQL and SQLite: `.text("a.b")` reads the key `a.b`. A double quote in a key is written `\u0022` on SQLite.
- **SQL Server.** A boolean predicate in value position prints as `CASE WHEN … END`, `where(or())` prints `(1=0)`, and MERGE ends with `;`. `anyOf` and `allOf` take an array or a subquery and are exported from `sumak/pg`, `sumak/mysql` and `sumak/mssql`.
- **MySQL.** A multi-table UPDATE qualifies its SET columns and refuses `orderBy` and `limit`. The CTE of `INSERT … SELECT` goes where MySQL parses it: `insertInto().with().values()` throws, use `fromSelect`.
- **SQLite.** An upsert from a SELECT gets `WHERE true`, so `ON CONFLICT` is not read as a join.

### Where the functions exist

The MySQL column is the MySQL dialect, MariaDB included. A function MariaDB lacks throws at compile (see [Versions and MariaDB](#versions-and-mariadb)).

| Exported from           | Functions                                                                                                                                                                                                                                                                                                                                                                             |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| all four                | `count`, `sum`, `avg`, `min`, `max`, `stringAgg`, `jsonBuildObject`, `jsonExists`, `textSearch`, `tuple`, `case_`, `caseOn`, `coalesce`, `nullif`, `greatest`, `least`, `now`, `currentTimestamp`, `extract`, `dateAdd`, `dateSub`, `dateDiff`, `rowNumber`, `rank`, `denseRank`, `ntile`, `lag`, `lead`, `firstValue`, `lastValue`, the string and numeric functions not named below |
| `pg`, `mysql`, `sqlite` | `jsonAgg`, `nthValue`, `random`                                                                                                                                                                                                                                                                                                                                                       |
| `pg`, `mysql`, `mssql`  | `stddev` and `variance` (with `Samp`, `Pop`), `jsonValue`, `rollup`, `grouping`, `anyOf`, `allOf`, `repeat`, `reverse`                                                                                                                                                                                                                                                                |
| `pg`, `mysql`           | `anyValue`, `bitAnd`, `bitOr`, `bitXor`, `jsonContains`, `lpad`, `rpad`, `regexpLike`, `regexpReplace`, `regexpSubstr`                                                                                                                                                                                                                                                                |
| `pg`, `sqlite`          | `toJson`, `textRank`, `highlight`                                                                                                                                                                                                                                                                                                                                                     |
| `pg`, `mssql`           | `cube`, `groupingSets`, `dateTrunc`, `jsonQuery`                                                                                                                                                                                                                                                                                                                                      |
| `pg`                    | arrays and `arrayAgg`, `boolAnd`, `boolOr`, `corr`, `covarPop`, `covarSamp`, `regr*`, `percentileCont`, `percentileDisc`, the other `jsonb` functions, the pgvector distances, `regexpMatches`, `overlay`, `age`, `nextval`, `currval`, `setval`, `mergeAction`                                                                                                                       |
| `mssql`                 | `mergeActionMssql`                                                                                                                                                                                                                                                                                                                                                                    |

## Schema Builder (DDL)

The DDL builders live in `sumak/ddl`, so importing `sumak` does not bundle them. `ddl(db)` returns the schema builder for the instance's dialect, `compileDDL(db, node)` prints a DDL node, and `generateDDL(db)` prints the statements that create the schema. The instance supplies the dialect and the schema.

### CREATE TABLE

```ts
import { sql } from "sumak"
import { compileDDL, ddl } from "sumak/ddl"

const schemaBuilder = ddl(db)

compileDDL(
  db,
  schemaBuilder
    .createTable("accounts")
    .ifNotExists()
    .addColumn("id", "serial", (c) => c.primaryKey())
    .addColumn("name", "varchar(255)", (c) => c.notNull())
    .addColumn("email", "varchar", (c) => c.unique().notNull())
    .addColumn("active", "boolean", (c) => c.defaultTo(sql.lit(true).node))
    .build(),
)
// CREATE TABLE IF NOT EXISTS "accounts" ("id" serial PRIMARY KEY, "name" varchar(255) NOT NULL, "email" varchar NOT NULL UNIQUE, "active" boolean DEFAULT TRUE)

// Foreign key with ON DELETE CASCADE
compileDDL(
  db,
  schemaBuilder
    .createTable("items")
    .addColumn("id", "serial", (c) => c.primaryKey())
    .addColumn("account_id", "integer", (c) =>
      c.notNull().references("accounts", "id").onDelete("CASCADE"),
    )
    .build(),
)
// CREATE TABLE "items" ("id" serial PRIMARY KEY, "account_id" integer NOT NULL REFERENCES "accounts"("id") ON DELETE CASCADE)

// Composite primary key
compileDDL(
  db,
  schemaBuilder
    .createTable("order_items")
    .addColumn("order_id", "integer")
    .addColumn("product_id", "integer")
    .addPrimaryKeyConstraint("pk_order_items", ["order_id", "product_id"])
    .build(),
)
// CREATE TABLE "order_items" ("order_id" integer, "product_id" integer, CONSTRAINT "pk_order_items" PRIMARY KEY ("order_id", "product_id"))
```

### ALTER TABLE

```ts
import { compileDDL, ddl } from "sumak/ddl"

const schemaBuilder = ddl(db)

compileDDL(
  db,
  schemaBuilder
    .alterTable("users")
    .addColumn("nick", "text", (c) => c.notNull())
    .build(),
)
// ALTER TABLE "users" ADD COLUMN "nick" text NOT NULL
compileDDL(db, schemaBuilder.alterTable("users").dropColumn("age").build())
// ALTER TABLE "users" DROP COLUMN "age"
compileDDL(db, schemaBuilder.alterTable("users").renameColumn("name", "full_name").build())
// ALTER TABLE "users" RENAME COLUMN "name" TO "full_name"
compileDDL(db, schemaBuilder.alterTable("users").renameTo("people").build())
// ALTER TABLE "users" RENAME TO "people"
compileDDL(
  db,
  schemaBuilder
    .alterTable("users")
    .alterColumn("age", { type: "set_data_type", dataType: "bigint" })
    .build(),
)
// ALTER TABLE "users" ALTER COLUMN "age" SET DATA TYPE bigint
compileDDL(
  db,
  schemaBuilder.alterTable("users").alterColumn("name", { type: "set_not_null" }).build(),
)
// ALTER TABLE "users" ALTER COLUMN "name" SET NOT NULL
```

### CREATE INDEX

```ts
import { sql } from "sumak"
import { compileDDL, ddl } from "sumak/ddl"

const schemaBuilder = ddl(db)

compileDDL(db, schemaBuilder.createIndex("idx_users_name").on("users").column("name").build())
// CREATE INDEX "idx_users_name" ON "users" ("name")
compileDDL(db, schemaBuilder.createIndex("uq_email").unique().on("users").column("email").build())
// CREATE UNIQUE INDEX "uq_email" ON "users" ("email")

// Multi-column with direction
compileDDL(
  db,
  schemaBuilder
    .createIndex("idx_multi")
    .on("users")
    .column("name", "ASC")
    .column("age", "DESC")
    .build(),
)
// CREATE INDEX "idx_multi" ON "users" ("name" ASC, "age" DESC)

// GIN index (PostgreSQL)
compileDDL(
  db,
  schemaBuilder.createIndex("idx_title").on("posts").column("title").using("gin").build(),
)
// CREATE INDEX "idx_title" ON "posts" USING gin ("title")

// Partial index
compileDDL(
  db,
  schemaBuilder
    .createIndex("idx_active")
    .on("users")
    .column("email")
    .where(sql<boolean>`active = true`)
    .build(),
)
// CREATE INDEX "idx_active" ON "users" ("email") WHERE active = true
```

An index column is a key, or `{ column | expression, direction, nulls, opclass, collate, prefix }`; an index also takes `include` and `with` (`WITH (fillfactor = 70)`). In a schema the keys are TypeScript keys and print as database names:

```ts
import { defineSchema, defineTable, serial, sql, text, timestamp } from "sumak"

const users = defineTable(
  "users",
  { id: serial().primaryKey(), email: text(), createdAt: timestamp(), name: text() },
  {
    indexes: [
      {
        name: "users_lower_email",
        columns: [
          { expression: sql`lower(email)`, opclass: "text_pattern_ops" },
          { column: "createdAt", direction: "desc", nulls: "last" },
        ],
        include: ["name"],
        with: { fillfactor: 70 },
      },
    ],
  },
)
const schema = defineSchema({ tables: { users } })
// CREATE INDEX "users_lower_email" ON "users" ((lower(email)) "text_pattern_ops", "createdAt" DESC NULLS LAST) INCLUDE ("name") WITH (fillfactor = 70)
```

`include` is PostgreSQL and SQL Server; `opclass`, `nulls` and `with` are PostgreSQL; `prefix` (`` `email`(10) ``) is MySQL; `collate` is PostgreSQL and SQLite; `expression` is PostgreSQL, MySQL and SQLite. Another dialect throws `UnsupportedDialectFeatureError`. `diffSchemas` replaces an index whose definition changed with `DROP INDEX` then `CREATE INDEX`.

### CREATE VIEW and DROP

```ts
import { compileDDL, ddl } from "sumak/ddl"

const schemaBuilder = ddl(db)
const activeUsers = db.selectFrom("users").select("id", "name").build()

compileDDL(db, schemaBuilder.createView("active_users").asSelect(activeUsers).build())
// CREATE VIEW "active_users" AS SELECT "id", "name" FROM "users"
compileDDL(db, schemaBuilder.createView("stats").materialized().asSelect(activeUsers).build())
// CREATE MATERIALIZED VIEW "stats" AS SELECT "id", "name" FROM "users"
compileDDL(
  db,
  schemaBuilder
    .createView("my_view")
    .orReplace()
    .columns("id", "name")
    .asSelect(activeUsers)
    .build(),
)
// CREATE OR REPLACE VIEW "my_view" ("id", "name") AS SELECT "id", "name" FROM "users"

compileDDL(db, schemaBuilder.dropTable("users").ifExists().cascade().build())
// DROP TABLE IF EXISTS "users" CASCADE
compileDDL(db, schemaBuilder.dropIndex("idx_name").ifExists().build())
// DROP INDEX IF EXISTS "idx_name"
compileDDL(db, schemaBuilder.dropView("my_view").materialized().ifExists().build())
// DROP MATERIALIZED VIEW IF EXISTS "my_view"
```

The query of a `CREATE VIEW` goes through the plugins, so a view over a `multiTenant` table does not capture every tenant's rows.

### Generate from the schema

```ts
import { generateDDL } from "sumak/ddl"

const statements = generateDDL(db) // CompiledQuery[]
const safe = generateDDL(db, { ifNotExists: true })
```

`generateDDL` keeps composite keys, checks, generated columns and expression defaults, and returns a `CREATE INDEX` statement after each table for the indexes it declares. Namespaces, sequences, roles and enums come before the tables, grants after them. With `ifNotExists` an enum is created in a `DO` block that ignores an existing type. For the schema at the top:

```sql
CREATE TABLE "users" ("id" serial PRIMARY KEY NOT NULL, "name" text NOT NULL, "email" text NOT NULL UNIQUE, "age" integer, "active" boolean NOT NULL DEFAULT TRUE, "managerId" integer, "meta" jsonb)
CREATE TABLE "posts" ("id" serial PRIMARY KEY NOT NULL, "userId" integer NOT NULL REFERENCES "users"("id"), "title" text NOT NULL, "views" integer NOT NULL DEFAULT 0, "published" boolean NOT NULL DEFAULT FALSE)
```

**Column types per dialect.** DDL prints each database's own type. PostgreSQL uses the factory's name; where another database needs something else:

| Factory                | SQLite    | MySQL                             | SQL Server                       |
| ---------------------- | --------- | --------------------------------- | -------------------------------- |
| `serial` / `bigserial` | `integer` | `int` / `bigint` `AUTO_INCREMENT` | `int` / `bigint` `IDENTITY(1,1)` |
| `boolean`              | as is     | as is                             | `bit`                            |
| `text`                 | as is     | as is, not as a key               | `nvarchar(max)`, not as a key    |
| `varchar(n)`           | as is     | as is                             | `nvarchar(n)`                    |
| `char(n)`              | as is     | as is                             | `nchar(n)`                       |
| `timestamp`            | as is     | `datetime(6)`                     | `datetime2`                      |
| `timestamptz`          | as is     | `datetime(6)`                     | `datetimeoffset`                 |
| `doublePrecision`      | as is     | as is                             | `float`                          |
| `uuid`                 | `text`    | `char(36)`                        | `uniqueidentifier`               |
| `json` / `jsonb`       | `text`    | `json`                            | `nvarchar(max)`                  |
| `bytea`                | `blob`    | `longblob`                        | `varbinary(max)`                 |
| `interval`             | throws    | throws                            | throws                           |

A unique, primary key or indexed `text` column throws on MySQL and SQL Server: use `varchar(n)`. A type name that no factory produces is printed as written. An auto-increment column that is not a key throws on SQLite and MySQL. SQL Server names its constraints `<table>_<column>_key`, `_check` and `_fkey`, as PostgreSQL does.

## Full-Text Search

`textSearch(columns, query, options?)`. Same call, the dialect's syntax:

```ts
import { textSearch } from "sumak/pg"

db.selectFrom("posts")
  .select("id")
  .where(({ posts }) => textSearch([posts.title], "alice"))
  .toSQL()
// SELECT "id" FROM "posts" WHERE (to_tsvector("title") @@ to_tsquery($1))
// params: ["alice"]

mysqlDb
  .selectFrom("posts")
  .select("id")
  .where(({ posts }) => textSearch([posts.title], "alice"))
  .toSQL()
// SELECT `id` FROM `posts` WHERE MATCH(`title`) AGAINST(?)
// params: ["alice"]

sqliteDb
  .selectFrom("posts")
  .select("id")
  .where(({ posts }) => textSearch([posts.title], "alice"))
  .toSQL()
// SELECT "id" FROM "posts" WHERE ("title" MATCH ?)
// params: ["alice"]

mssqlDb
  .selectFrom("posts")
  .select("id")
  .where(({ posts }) => textSearch([posts.title], "alice"))
  .toSQL()
// SELECT [id] FROM [posts] WHERE CONTAINS(([title]), @p0)
// params: ["alice"]
```

On PostgreSQL `{ mode: "web" }` reads the query as a search box does (`websearch_to_tsquery`): quotes, `or` and a leading `-`.

`textRank(search)` and `highlight` exist on PostgreSQL and SQLite. A larger rank is a better match on both.

```ts
import { highlight, textRank, textSearch } from "sumak/pg"

db.selectFrom("posts")
  .select(({ posts }) => {
    const search = textSearch([posts.title], "alice", { mode: "web" })
    return {
      rank: textRank(search),
      title: highlight(posts.title, search, { start: "<b>", stop: "</b>" }),
    }
  })
  .toSQL()
// SELECT ts_rank(to_tsvector("title"), websearch_to_tsquery($1)) AS "rank", ts_headline("title", websearch_to_tsquery($2), $3) AS "title" FROM "posts"
// params: ["alice","alice","StartSel=\"<b>\", StopSel=\"</b>\""]
```

On SQLite the call is `highlight(search, { column: 0, start, stop })`, with the index of the column in the FTS5 table, and that table is in FROM without an alias. `highlight` does not escape HTML in the text around the match.

## Temporal Tables (SQL:2011)

SQL Server only (`FOR SYSTEM_TIME`). The clause takes expression nodes; `.node` of `val(...)` is a bound parameter.

```ts
import { val } from "sumak"

// Point-in-time query
mssqlDb
  .selectFrom("users")
  .select("id")
  .forSystemTime({ kind: "as_of", timestamp: val("2024-01-01").node })
  .toSQL()
// SELECT [id] FROM [users] FOR SYSTEM_TIME AS OF @p0
// params: ["2024-01-01"]

// Time range
mssqlDb
  .selectFrom("users")
  .select("id")
  .forSystemTime({ kind: "between", start: val("2024-01-01").node, end: val("2024-12-31").node })
  .toSQL()
// SELECT [id] FROM [users] FOR SYSTEM_TIME BETWEEN @p0 AND @p1
// params: ["2024-01-01","2024-12-31"]

// Full history
mssqlDb.selectFrom("users").select("id").forSystemTime({ kind: "all" }).toSQL()
// SELECT [id] FROM [users] FOR SYSTEM_TIME ALL
```

Modes: `as_of`, `from_to`, `between`, `contained_in`, `all`.

## Compiled Queries

**Writing a query and running one are two different phases, and this is where
you say so.** A query's shape is fixed where you type it; only the values change
per request. Compile it once, at module load, and a request does nothing but
fill in the parameters.

Measured on a Linux x86-64 laptop, Node 24, for the same query:

| path                                 | per call |
| ------------------------------------ | -------: |
| `.toSQL()` — rebuilds and recompiles | ~3,200ns |
| `.toCompiled()` — no parameters      |   ~6.7ns |
| `.toCompiled()` — one parameter      |   ~5.8ns |
| `.toCompiled()` — two parameters     |  ~12.1ns |

Everything the pipeline does — hooks, rewrite rules, plugin transforms,
normalization, printing — happens once, when the query is compiled. Nothing is
left for the request but building the parameter array.

Two things are read at every call instead. A function `tenantId` of
`multiTenant` is called for each call of the compiled query, so one compiled
query serves every tenant. A function `ability` of `caslAuthz` decides the SQL
itself, so a query compiled on that instance compiles again at every call. So
does a write into which `audit({ userId })` or `defaults()` puts a value.

It also buys something the numbers above do not show, and this is the larger
half. A compiled query's SQL text is fixed, so it is sent to PostgreSQL as a
**named prepared statement** — parsed and planned once per connection, then
reused. Against pglite the same query costs 243µs prepared and 303µs not, and
that 60µs is twenty times what compiling ever cost. Nothing is required to opt
in: `.toCompiled()` carries a `statementName`, `sumak_` and 12 hex digits of a
hash of its SQL, and `pgDriver` uses it. It keeps at most 256 names on a
connection; `namedStatements` in the [driver options](#driver-options) changes
that or turns it off. Drivers that cannot keep prepared statements ignore the name.

Measured end to end, a single query against a local engine shows no difference
— ~330µs either way — because the compile it removes is ~1% of that. The split
pays on a cold start, under CPU pressure, and through the plan reuse above.

Reach for `.toSQL()` when the query's shape genuinely varies per request, and
for `.toCompiled()` everywhere else.

### `.toCompiled()`

Every builder has a `.toCompiled<P>()` method that ends the chain and returns
a reusable query function. `placeholder(name)` marks a value that comes later:

```ts
import { placeholder } from "sumak"

const findUser = db
  .selectFrom("users")
  .select("id", "name")
  .where(({ users }) => users.id.eq(placeholder("userId")))
  .toCompiled<{ userId: number }>()

findUser({ userId: 42 })
// { sql: 'SELECT "id", "name" FROM "users" WHERE ("id" = $1)', params: [42] }

findUser.sql // pre-baked SQL string
```

It runs, too — the fast path is not the inconvenient one. The rows are typed like the query's:

```ts norun
import { placeholder } from "sumak"

const findUser = db
  .selectFrom("users")
  .select("id", "name")
  .where(({ users }) => users.id.eq(placeholder("userId")))
  .toCompiled<{ userId: number }>()

const rows = await findUser.many({ userId: 42 }) // { id: number; name: string }[]
const row = await findUser.one({ userId: 42 }) // one row, or throws
const maybe = await findUser.first({ userId: 42 }) // one row, or null

// Also works on UPDATE / INSERT / DELETE; run() returns the rows touched
const renameUser = db
  .update("users")
  .set({ name: placeholder("newName") })
  .where(({ users }) => users.id.eq(placeholder("id")))
  .toCompiled<{ id: number; newName: string }>()

await renameUser.run({ id: 1, newName: "ada" })
```

### Inside a transaction

A compiled query captures the instance it was built from — that is what lets it
run itself. A transaction holds its own connection, so a query compiled outside
one would send its statement down the pool and commit while the transaction
around it rolls back. Bind it first:

```ts norun
import { placeholder } from "sumak"

const addUser = db
  .insertInto("users")
  .values({ name: placeholder("name"), email: placeholder("email") })
  .toCompiled<{ name: string; email: string }>()

await db.transaction(async (tx) => {
  await tx.prepared(addUser).run({ name: "Ada", email: "ada@example.com" }) // on the transaction's connection
})
```

`tx.prepared(...)` compiles the SQL again for that instance — once, not per
call — and leaves the original untouched. Compiling inside the transaction
block works too; `prepared` exists so a query defined at module load can be
reused there.

## Functions and Triggers

Database infrastructure written as typed code, so it lives in the repository
with everything else instead of in `.sql` files a deploy script has to remember
to run ([#91](https://github.com/productdevbook/sumak/issues/91)). The builders
come from `sumak/ddl`.

An expression body is one `RETURN`. The arguments arrive as expressions; `expr(x)` gives them the methods.

```ts
import { expr, sql } from "sumak"
import { arg, compileDDL, createFunction } from "sumak/ddl"

const computeTaxes = createFunction("compute_taxes")
  .args({ price: arg("numeric"), tax: arg("numeric", { default: sql.lit(0.2) }) })
  .returns("numeric")
  .languageSql()
  .body(({ price, tax }) => expr(price).mul(expr(tax).add(sql<number>`1`)))
  .build()

compileDDL(db, computeTaxes.node)
// CREATE FUNCTION "compute_taxes"("price" numeric, "tax" numeric DEFAULT 0.2) RETURNS numeric LANGUAGE sql AS $$ SELECT ("price" * ("tax" + 1)) $$

// Call it in a query
db.selectFrom("posts")
  .select(({ posts }) => ({ total: computeTaxes.call({ price: posts.views, tax: 0.18 }) }))
  .toSQL()
// SELECT compute_taxes("views", 0.18) AS "total" FROM "posts"
```

`.plpgsql()` gives the body branches, loops and variables:

```ts
import { expr, sql } from "sumak"
import { arg, compileDDL, createFunction } from "sumak/ddl"

const computeTotal = createFunction("compute_total")
  .args({ price: arg("integer"), quantity: arg("integer") })
  .returns("integer")
  .orReplace()
  .plpgsql((b, { price, quantity }) => {
    b.if(expr(quantity).lte(sql<number>`0`), (t) =>
      t.raise("exception", "quantity must be positive"),
    )
    b.return(expr(price).mul(quantity))
  })

compileDDL(db, computeTotal.buildNode())
// CREATE OR REPLACE FUNCTION "compute_total"("price" integer, "quantity" integer) RETURNS integer LANGUAGE plpgsql AS $$ BEGIN IF ("quantity" <= 0) THEN RAISE EXCEPTION 'quantity must be positive'; END IF; RETURN ("price" * "quantity"); END $$
```

The block covers `DECLARE`, assignment, `IF` / `ELSIF` / `ELSE`, `WHILE`, `FOR`
over a range or a query, bare `LOOP`, `EXIT` and `CONTINUE` with `WHEN`, `RAISE`
with `USING`, `PERFORM`, embedded statements, nested blocks, and `RETURN` /
`RETURN NEXT` / `RETURN QUERY`.

A trigger function gets the row plpgsql puts in scope:

```ts
import { column, expr, sql } from "sumak"
import { compileDDL, createFunction, createTrigger, triggerScope } from "sumak/ddl"

const row = triggerScope<{ id: number; name: string; price: number }>(["id", "name", "price"])

const guardPrice = createFunction("guard_price")
  .returns("trigger")
  .orReplace()
  .plpgsql((b) => {
    b.if(expr(row.new.price).lte(sql<number>`0`), (x) =>
      x.raise("exception", "price must be positive"),
    )
    b.return(column("new"))
  })

const trigger = createTrigger("products_guard")
  .on("products")
  .before("INSERT")
  .forEachRow()
  .executeFunction("guard_price")

compileDDL(db, guardPrice.buildNode())
// CREATE OR REPLACE FUNCTION "guard_price"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF ("new"."price" <= 0) THEN RAISE EXCEPTION 'price must be positive'; END IF; RETURN "new"; END $$
compileDDL(db, trigger.build())
// CREATE TRIGGER "products_guard" BEFORE INSERT ON "products" FOR EACH ROW EXECUTE FUNCTION "guard_price"()
```

`row.new` / `row.old` are the row before and after, `row.op` is `TG_OP`, and `row.table`
/ `row.schema` are `TG_TABLE_NAME` / `TG_TABLE_SCHEMA`. They are emitted in lower
case because plpgsql folds unquoted identifiers down — a quoted `"NEW"` is a
different name and resolves to nothing.

In `defineSchema` the same builders become typed calls: `.functions(() => ({ priceWithTax: ... }))` gives `db.fn.priceWithTax({ net: posts.views })`, and `.triggers(...)` takes the function by its key. See [Schema as code](#schema-as-code).

Things worth knowing:

- **Write literals as `sql<number>`0``, not `.lte(0)`.** A plain value is bound as a parameter, and inside `$$ … $$` a placeholder names one of the function's own arguments, so `quantity <= $1` would compare with the first argument. sumak refuses a parameter in an embedded _statement_; a parameter in an expression such as the `IF` condition above is **not** caught: use a `sql` literal there.
- A plpgsql body is a string literal to the outer parser, so a malformed body
  creates the function and fails when it is called. sumak's own tests run every
  function against a real engine for that reason, and yours should too.
- `.call()` takes every argument, also those that have a default.

PostgreSQL only. MySQL and MSSQL have functions with divergent grammar; SQLite
has none.

## Query Optimization

Every statement is normalized before it prints. Rewrite rules are yours to add: there are none by default, because a rule that changes which rows a statement selects does not belong in a default pipeline.

### Normalization (NbE)

Enabled by default. Only exact passes, so a normalized statement selects the same rows on every dialect and keeps every parameter:

- **Flatten AND/OR:** `(a AND (b AND c))` → `(a AND b AND c)`
- **Drop TRUE conjuncts:** `x AND true` → `x`, and `WHERE true` is no WHERE
- **Fold integer arithmetic:** `1 + 2` → `3`, for `+`, `-` and `*` when the operands and the result fit in 32 bits

Predicates and parameters are never removed or merged, even when two of them hold the same value: collapsing them would make the emitted SQL a function of what the caller passed, and one call site emitting several SQL texts costs the database its prepared-statement plan.

`normalize` is `true`, `false`, or an object with `flattenLogical`, `simplifyTautologies` and `foldConstants`.

```ts
import { sumak } from "sumak"
import { pgDialect } from "sumak/pg"

const withoutNbe = sumak({ dialect: pgDialect(), schema, normalize: false })
```

### Rewrite rules

```ts
import { createRule, sumak } from "sumak"
import { pgDialect } from "sumak/pg"

const defaultLimit = createRule({
  name: "default-limit",
  match: (node) => node.type === "select" && !node.limit,
  apply: (node) =>
    node.type === "select" ? { ...node, limit: { type: "literal", value: 1000 } } : node,
})

const limited = sumak({ dialect: pgDialect(), schema, optimize: { rules: [defaultLimit] } })

limited.selectFrom("users").select("id").toSQL()
// SELECT "id" FROM "users" LIMIT $1
// params: [1000]
```

`optimize: { rules, maxIterations? }` runs the rules in order, over and over, until none changes the statement (at most 10 passes by default). They run after the before-hooks and **before the plugins**, so a rule never sees the predicates a plugin adds and cannot remove them.

---

## Plugins

Plugins are plain factory functions — no `new`, no class imports. They rewrite the AST of every statement, so a plugin cannot be skipped: there is no way to print a query without them. A plugin option that names a table or column the schema does not have throws when the instance is created (and in `db.use()`):

```text
Plugin "soft-delete" names the table "user", which is not in the schema. Tables: [users, posts, ...].
```

Plugins run on the statement after the before-hooks and your rewrite rules, in the order you list them. Normalization, the check that every UPDATE and DELETE has a WHERE, and the printer come after them. A hook therefore never sees the predicate a plugin adds, and cannot take it off.

The examples in this chapter use this schema; the plugin default column names (`deleted_at`, `tenant_id`, `created_at`, `updated_at`, `version`) are the ones it has.

<!-- docs:prelude plugins -->

```ts
import { boolean, defineSchema, integer, serial, text, timestamp } from "sumak"

const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      email: text(),
      tenant_id: integer().notNull(),
      version: integer().notNull().defaultTo(1),
      deleted_at: timestamp(),
      created_at: timestamp(),
      updated_at: timestamp(),
    },
    posts: {
      id: serial().primaryKey(),
      title: text().notNull(),
      tenant_id: integer().notNull(),
      authorId: integer().notNull(),
      published: boolean().notNull().defaultTo(false),
      status: text().notNull().defaultTo("draft"),
    },
    orders: {
      id: serial().primaryKey(),
      currency: text().notNull(),
      tenant_id: integer().notNull(),
    },
    currency_rates: {
      code: text().primaryKey(),
      rate: integer().notNull(),
    },
  },
})
```

### withSchema

Prefixes every table that has no schema of its own. A dotted name (`"audit.logs"`) is left alone.

```ts
import { sumak, withSchema } from "sumak"
import { pgDialect } from "sumak/pg"

const db = sumak({ dialect: pgDialect(), schema, plugins: [withSchema("public")] })

db.selectFrom("users").select("id").toSQL()
// SELECT "id" FROM "public"."users"
```

`db.withSchema("tenant_42")` returns a new instance with the same plugins plus that prefix.

### softDelete

The plugin filters a listed table in every position it is read in: FROM, every join (INNER and LEFT in `ON`; RIGHT, FULL and CROSS as a derived table), `UPDATE` and its `FROM`, `DELETE … USING` and its joins, and a MERGE's source and target. **A DELETE of the table itself is left untouched**: calling `db.deleteFrom()` still performs a hard DELETE. For soft delete writes, use the explicit `db.softDelete(table)` / `db.restore(table)` builders below.

```ts
import { sumak, softDelete } from "sumak"
import { pgDialect } from "sumak/pg"

const db = sumak({ dialect: pgDialect(), schema, plugins: [softDelete({ tables: ["users"] })] })

db.selectFrom("users").select("id").toSQL()
// SELECT "id" FROM "users" WHERE ("deleted_at" IS NULL)

db.update("users")
  .set({ name: "Bob" })
  .where(({ users }) => users.id.eq(1))
  .toSQL()
// UPDATE "users" SET "name" = $1 WHERE (("id" = $2) AND ("deleted_at" IS NULL))
// params: ["Bob",1]

// A deleted user does not come back through a join
db.selectFrom("posts")
  .leftJoin("users", ({ posts, users }) => users.id.eq(posts.authorId))
  .select("title")
  .toSQL()
// SELECT "title" FROM "posts" LEFT JOIN "users" ON (("users"."id" = "posts"."authorId") AND ("users"."deleted_at" IS NULL))

// Hard delete still works — no silent rewrite:
db.deleteFrom("users")
  .where(({ users }) => users.id.eq(1))
  .toSQL()
// DELETE FROM "users" WHERE ("id" = $1)
// params: [1]
```

#### Explicit soft delete / restore

```ts
import { sumak, softDelete } from "sumak"
import { pgDialect } from "sumak/pg"

const db = sumak({ dialect: pgDialect(), schema, plugins: [softDelete({ tables: ["users"] })] })

// Soft delete — race-safe (AND deleted_at IS NULL prevents double-toggle):
db.softDelete("users")
  .where(({ users }) => users.id.eq(1))
  .toSQL()
// UPDATE "users" SET "deleted_at" = CURRENT_TIMESTAMP WHERE (("id" = $1) AND ("deleted_at" IS NULL))
// params: [1]

// Restore — only affects currently-deleted rows:
db.restore("users")
  .where(({ users }) => users.id.eq(1))
  .toSQL()
// UPDATE "users" SET "deleted_at" = NULL WHERE (("id" = $1) AND ("deleted_at" IS NOT NULL))
// params: [1]

// Like any UPDATE, they need a WHERE or .allRows()
db.softDelete("users").allRows().toSQL()
// UPDATE "users" SET "deleted_at" = CURRENT_TIMESTAMP WHERE ("deleted_at" IS NULL)
```

#### Bypass with `.includeDeleted()` / `.onlyDeleted()`

```ts
import { sumak, softDelete } from "sumak"
import { pgDialect } from "sumak/pg"

const db = sumak({ dialect: pgDialect(), schema, plugins: [softDelete({ tables: ["users"] })] })

db.selectFrom("users").select("id").includeDeleted().toSQL()
// SELECT "id" FROM "users"

db.selectFrom("users").select("id").onlyDeleted().toSQL()
// SELECT "id" FROM "users" WHERE ("deleted_at" IS NOT NULL)

// Admin operations: target deleted rows too
db.update("users")
  .set({ name: "x" })
  .where(({ users }) => users.id.eq(1))
  .includeDeleted()
  .toSQL()
// UPDATE "users" SET "name" = $1 WHERE ("id" = $2)
// params: ["x",1]
```

`.includeDeleted()` leaves the whole statement unfiltered, joins included. `.onlyDeleted()` shows the deleted rows of the statement's own table; its joins still read live rows. A subquery built separately keeps its own mode.

#### Column name and boolean flag

```ts
import { softDelete } from "sumak"

// Custom column:
softDelete({ tables: ["users"], column: "removed_at" })

// Boolean flag — WHERE deleted = FALSE / SET deleted = TRUE
// Faster to index on some databases; Hibernate 6.4-style.
softDelete({ tables: ["users"], flag: "boolean", column: "deleted" })
```

#### Caveats

- ⚠ **Soft delete does not cascade.** If a user has posts, soft-deleting the user leaves posts visible. Handle cascades at the application layer or via DB triggers.
- ⚠ **Unique constraint + soft delete**: `UNIQUE(email)` will break if you soft-delete then re-insert the same email. Use a partial unique index (sumak cannot generate it):
  ```sql
  CREATE UNIQUE INDEX users_email_active ON users(email) WHERE deleted_at IS NULL;
  ```
- `db.softDelete()` / `db.restore()` also run: with a driver they have `exec()`, `many()`, `one()` and `first()` (use `.returningAll()` for rows).
- `softDelete` / `restore` require the plugin to be registered for the table — they throw an explicit error otherwise.
- The predicate is qualified (`"users"."deleted_at"`) when several tables are in scope.
- A deleted row reached through a LEFT JOIN reads as NULLs: the filter is in `ON`.
- **Not covered:** raw SQL and graph-table sources. `softDelete` is not a security boundary; use `multiTenant` or `caslAuthz` for that.

### audit

Fills `created_at` and `updated_at` (options `createdAt`, `updatedAt`, and `createdBy`, `updatedBy` with `userId`).

```ts
import { sumak, audit } from "sumak"
import { pgDialect } from "sumak/pg"

const db = sumak({ dialect: pgDialect(), schema, plugins: [audit({ tables: ["users"] })] })

db.insertInto("users").values({ name: "Alice", tenant_id: 1 }).toSQL()
// INSERT INTO "users" ("name", "tenant_id", "created_at", "updated_at") VALUES ($1, $2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
// params: ["Alice",1]

db.update("users")
  .set({ name: "Bob" })
  .where(({ users }) => users.id.eq(1))
  .toSQL()
// UPDATE "users" SET "name" = $1, "updated_at" = CURRENT_TIMESTAMP WHERE ("id" = $2)
// params: ["Bob",1]
```

### multiTenant

A listed table is filtered wherever it occurs in a statement, or compilation throws. `tenantId` is a value or a function. A function is called for every statement, and for every call of a compiled query: use one for per-request resolution. A tenant id of `undefined` or `null` throws `RowScopeError`; it is never bound as a value.

```ts
import { sumak, multiTenant } from "sumak"
import { pgDialect } from "sumak/pg"

let currentTenantId = 7

const db = sumak({
  dialect: pgDialect(),
  schema,
  plugins: [multiTenant({ tables: ["users", "posts"], tenantId: () => currentTenantId })],
})

db.selectFrom("users").select("id").toSQL()
// SELECT "id" FROM "users" WHERE ("tenant_id" = $1)
// params: [7]

// The type asks for tenant_id (the column is NOT NULL); it must be the current tenant.
db.insertInto("users").values({ name: "Alice", tenant_id: 7 }).toSQL()
// INSERT INTO "users" ("name", "tenant_id") VALUES ($1, $2)
// params: ["Alice",7]
```

An insert that leaves the column out gets it added, which is what you want when the column has a default and so is optional in the type. Options: `column` (default `"tenant_id"`) and `strict` (default `false`).

**Where the filter goes**

- **FROM and every JOIN, independently.** A listed table is scoped even when it is joined to an unlisted one. INNER and LEFT joins get the predicate in `ON`. RIGHT, FULL and CROSS joins, and a FROM that a RIGHT or FULL join preserves, use a derived table: `(SELECT * FROM "t" WHERE "t"."tenant_id" = $1) AS "t"`.
- **UPDATE … FROM / joins, DELETE … USING / joins.** The target and every listed table are filtered.
- **INSERT.** The tenant column is added, also to `INSERT … SELECT` and `DEFAULT VALUES`. `INSERT … SELECT` needs a column list.
- **Upsert.** `ON CONFLICT DO UPDATE` and `ON DUPLICATE KEY UPDATE` change only the tenant's own rows, and their update cannot assign the tenant column.
- **MERGE.** A listed source is filtered before matching. A listed target gets the predicate in `ON`, and `WHEN NOT MATCHED BY SOURCE` branches carry it too. An update branch cannot assign the tenant column; an insert branch writes the current id.

```ts
import { sumak, multiTenant } from "sumak"
import { pgDialect } from "sumak/pg"

const db = sumak({
  dialect: pgDialect(),
  schema,
  plugins: [multiTenant({ tables: ["users", "posts"], tenantId: 7 })],
})

// RIGHT JOIN: both sides become filtered derived tables
db.selectFrom("users")
  .rightJoin("posts", ({ users, posts }) => posts.authorId.eq(users.id))
  .select(({ users, posts }) => ({ name: users.name, title: posts.title }))
  .toSQL()
// SELECT "users"."name" AS "name", "posts"."title" AS "title" FROM (SELECT * FROM "users" WHERE ("users"."tenant_id" = $1)) AS "users" RIGHT JOIN (SELECT * FROM "posts" WHERE ("posts"."tenant_id" = $2)) AS "posts" ON ("posts"."authorId" = "users"."id")
// params: [7,7]
```

**`RowScopeError`** is thrown at compile time when:

- a value written to the tenant column (INSERT, `UPDATE SET`, MERGE insert) is not the current tenant id;
- an upsert's update (`DO UPDATE SET`, `ON DUPLICATE KEY UPDATE`) or a MERGE update assigns the tenant column;
- `tenantId` is `undefined` or `null`;
- the statement is `INSERT OR REPLACE` on a listed table;
- `INSERT … SELECT *`, or a SELECT whose column count differs from the insert columns, targets a listed table;
- an INSERT has no column list;
- a listed `UPDATE … FROM` / `DELETE … USING` table is followed by a RIGHT or FULL join;
- the query selects from or joins a [view](#views-and-row-scoping) that reads a listed table and is itself neither listed nor accepted.

It has `plugin`, `table` and `reason` fields and extends `SecurityError`.

<!-- docs:setup
import { multiTenant, sumak } from "sumak"
import { pgDialect } from "sumak/pg"

const db = sumak({
  dialect: pgDialect(),
  schema,
  plugins: [multiTenant({ tables: ["users", "posts"], tenantId: 7 })],
})
-->

```ts norun
import { RowScopeError } from "sumak"

try {
  db.insertInto("users").values({ name: "Mallory", tenant_id: 8 }).toSQL() // another tenant's id
} catch (error) {
  if (error instanceof RowScopeError) console.error(error.plugin, error.table, error.reason)
}
```

The tenant predicate does not count as a WHERE. An `update(...).set(...)` or `deleteFrom(...)` without its own filter throws, and `.allRows()` writes every row of the current tenant, no more.

**Strict mode.** With `strict: true`, a SELECT that mixes a listed table and an unlisted one throws `CrossTenantJoinError`, whichever of the two is in FROM and whichever is joined. Opt out for one query with `.crossTenant({ reason })`; the listed tables stay filtered. Without `strict`, an unlisted table in the same query is not filtered, so leave it unlisted only if it holds shared data.

```ts
import { sumak, multiTenant } from "sumak"
import { pgDialect } from "sumak/pg"

const db = sumak({
  dialect: pgDialect(),
  schema,
  plugins: [multiTenant({ tables: ["orders"], tenantId: 1, strict: true })],
})

db.selectFrom("orders")
  .leftJoin("currency_rates", ({ orders, currency_rates }) =>
    orders.currency.eq(currency_rates.code),
  )
  .select("id")
  .crossTenant({ reason: "currency_rates is global reference data" })
  .toSQL()
// SELECT "id" FROM "orders" LEFT JOIN "currency_rates" ON ("orders"."currency" = "currency_rates"."code") WHERE ("orders"."tenant_id" = $1)
// params: [1]
```

Without `.crossTenant(...)` that query throws `CrossTenantJoinError`.

**Not covered:** raw SQL (`db.raw`, `sql`), and graph-table sources. A table reached through them is not filtered.

#### Views and row scoping

A view is a stored query, and the database runs it without the plugin. When a query selects from or joins a `defineSchema` view whose query reads a scoped table (directly, or through other views), the view would return every tenant's rows, so compilation throws `RowScopeError`. Decide per view:

- **List the view in `tables`.** It must have the tenant column; it is then filtered like a table.
- **Accept it with `unscopedViews`** when it holds data that is not tenant data, or you filter it yourself.

<!-- docs:setup
const currentTenantId = 7
-->

```ts
import { multiTenant, sumak } from "sumak"
import { pgDialect } from "sumak/pg"

const db = sumak({
  dialect: pgDialect(),
  schema,
  plugins: [
    multiTenant({
      tables: ["users", "activeUsers"], // the view has a tenant_id column
      tenantId: () => currentTenantId,
      unscopedViews: ["publicStats"], // reads users, but only aggregates
    }),
  ],
})
```

The same applies to `caslAuthz`: list the view where you list its tables (`subjects`), or name it in `unscopedViews`.

### queryLimit

```ts
import { sumak, queryLimit } from "sumak"
import { pgDialect } from "sumak/pg"

const db = sumak({ dialect: pgDialect(), schema, plugins: [queryLimit({ maxRows: 1000 })] })

db.selectFrom("users").select("id").toSQL()
// SELECT "id" FROM "users" LIMIT $1
// params: [1000]

// An explicit limit is kept
db.selectFrom("users").select("id").limit(5).toSQL()
// SELECT "id" FROM "users" LIMIT $1
// params: [5]
```

The limit goes on the statement itself. A subquery, a derived table, a CTE, an operand of a set operation, nested rows, the SELECT of an INSERT and the query of a view keep every row; write `.limit()` there when they need one.

### optimisticLock

Adds `WHERE version = N` and `SET version = version + 1` to every UPDATE on the listed tables. `currentVersion` is a value or a function called for every query.

```ts
import { sumak, optimisticLock } from "sumak"
import { pgDialect } from "sumak/pg"

let rowVersion = 3

const db = sumak({
  dialect: pgDialect(),
  schema,
  plugins: [optimisticLock({ tables: ["users"], currentVersion: () => rowVersion })],
})

// rowVersion = fetchedRow.version, before each update
db.update("users")
  .set({ name: "Bob" })
  .where(({ users }) => users.id.eq(1))
  .toSQL()
// UPDATE "users" SET "name" = $1, "version" = ("version" + 1) WHERE (("id" = $2) AND ("version" = $3))
// params: ["Bob",1,3]
```

### dataMasking

Masks sensitive columns in query results.

```ts
import { sumak, dataMasking } from "sumak"
import { pgDialect } from "sumak/pg"

const db = sumak({
  dialect: pgDialect(),
  schema,
  plugins: [
    dataMasking({
      rules: [
        { column: "email", mask: "email" }, // "alice@example.com" → "al***@example.com"
        { column: "name", mask: "partial" }, // "John Doe" → "Jo***"
        { column: "email", mask: (v) => `***-${String(v).slice(-4)}` }, // custom
      ],
    }),
  ],
})
```

Built-in masks: `"email"`, `"phone"` (`"+1234567890"` → `"***7890"`), `"partial"`.

`dataMasking` masks by the column a value comes from, not only by the output name: an aliased column, a join, a derived table, a CTE, `select *` and `returning` all resolve to their schema column, so `select({ contact: users.email })` is masked like `email`. The split for an expression:

- the output is the column's value (`min`, `max`, `coalesce`, `nullif`, a `case` result, `cast` or `scalar()` of the column): masked with the column's rule;
- `count()`, `sum()`, `avg()`, comparisons, `IN`, `BETWEEN`, `IS NULL`, `EXISTS` and `LIKE` do not carry the value: left as they are;
- anything else that reads the column (`concat`, `lower`, `||`, `jsonAgg`, `jsonBuildObject`, `->>`, a scalar subquery that computes something from it, an `sql` template that names the column by reference or by word, a `UNION` that puts it under another name, an output without a name) throws `RawResultNotScopedError` (`SUMAK_RESULT_NOT_SCOPED`), naming the output and the column. A column name sumak cannot resolve to a table counts as the column.

List `dataMasking` before any plugin that renames outputs: when an output that holds a configured column is not in the row under its own name, it throws. A view is not resolved to the tables behind it, so add a rule for the name the view gives the column.

`.many()`, `.one()`, `.first()`, `.stream()`, compiled queries, `db.prepared()` and `returning` behave the same. The rows of `db.raw` have no column map: by default (`raw: "throw"`) the plugin throws `RawResultNotScopedError` when rows come back and none of the configured columns is among them, instead of returning the data unmasked; `dataMasking({ rules, raw: "byName" })` masks the configured names and returns the other columns as they are.

### subjectType (CASL / authorization)

Stamp every row coming back from a mapped table with a stable subject-type string. Authorization libraries like CASL can then match rules against the row directly, without the caller having to wrap results in `as(row, "Message")`.

<!-- docs:setup
import { createMongoAbility } from "@casl/ability"

const ability = createMongoAbility([{ action: "update", subject: "Post" }])
-->

```ts norun
import { sumak, subjectType } from "sumak"
import { pgDialect } from "sumak/pg"

const db = sumak({
  dialect: pgDialect(),
  driver,
  schema,
  plugins: [subjectType({ tables: { posts: "Post", users: "User" } })],
})

const post = await db
  .selectFrom("posts")
  .select("id", "title")
  .where(({ posts }) => posts.id.eq(1))
  .one()
// post.__typename === "Post"

// CASL — a rule referencing "Post" matches without a manual cast.
ability.can("update", post)
```

Customise the field name with `field: "_subject"`. The plugin never overwrites a field already present on the row. It fires on `.many()` / `.one()` / `.first()` — driverless `toSQL()` flows return unchanged SQL.

### caslAuthz (CASL rules → AST WHERE injection)

Turn a CASL `Ability` into SQL. The plugin rewrites every `SELECT` / `UPDATE` / `DELETE` on a mapped table to `AND` in the CASL-derived predicate, wherever the table occurs (FROM, joins, `UPDATE … FROM`, `DELETE … USING`, upserts, MERGE), the same way `@casl/prisma`'s `accessibleBy` rewrites Prisma queries — but we inject straight into sumak's AST, so EXPLAIN, `onQuery`, rewrite rules, and normalized statement caches all see the filtered query.

<!-- docs:prelude casl -->

```ts
import { AbilityBuilder, createMongoAbility } from "@casl/ability"
import { caslAuthz, sumak } from "sumak"
import { pgDialect } from "sumak/pg"

const currentUserId = 7

const { can, cannot, build } = new AbilityBuilder(createMongoAbility)
can("read", "Post", { authorId: currentUserId })
can("read", "Post", { published: true })
cannot("read", "Post", { status: "archived" })
can("update", "Post", { authorId: currentUserId })
const ability = build()

const db = sumak({
  dialect: pgDialect(),
  schema,
  plugins: [
    caslAuthz({
      ability,
      subjects: { posts: "Post" }, // table → CASL subject string
    }),
  ],
})

db.selectFrom("posts").select("id", "title").toSQL()
// SELECT "id", "title" FROM "posts" WHERE ((("published" = $1) AND (NOT ("status" = $2))) OR (("authorId" = $3) AND (NOT ("status" = $4))))
// params: [true,"archived",7,"archived"]

db.update("posts")
  .set({ title: "x" })
  .where(({ posts }) => posts.id.eq(7))
  .toSQL()
// UPDATE "posts" SET "title" = $1 WHERE (("id" = $2) AND ("authorId" = $3))
// params: ["x",7,7]
```

No CASL import is needed on the sumak side — the plugin depends on the structural `ability.rulesFor(...)` contract (stable across `@casl/ability` 5.x and 6.x), so sumak stays CASL-peer-dep-free.

**Rule priority.** The plugin follows CASL: a rule defined later wins. A `cannot` removes rows only from the `can` rules defined before it, so each `can` becomes `condition AND NOT cannot…`, as in the query above, where `cannot("read", "Post", { status: "archived" })` was defined last. An unconditional `cannot` ends the walk: nothing defined before it matches. The `can` rules are OR'd.

**Forbidden (no `can` rule).** An action with no `can` rule is forbidden, also when the ability has only `cannot` rules: it selects nothing. By default the plugin throws `ForbiddenByCaslError` at compile time — fail-loud matches the `@casl/prisma` default. For Postgres-RLS-style silent zero rows use `onForbidden: "empty"`, which injects a false predicate (`FALSE`, and `(1=0)` on SQL Server) instead:

```ts
import { caslAuthz } from "sumak"

caslAuthz({
  ability,
  subjects: { posts: "Post" },
  onForbidden: "empty", // SELECT still runs, returns zero rows
})
```

**Custom action names.** Remap sumak verbs to your ability actions:

```ts
import { caslAuthz } from "sumak"

caslAuthz({
  ability,
  subjects: { posts: "Post" },
  actions: { select: "view", update: "edit", delete: "remove" },
})
```

**Scope.**

- Fires on `SELECT`, `UPDATE`, `DELETE` (plus `RETURNING` rows), upserts and MERGE.
- A table that is only read (a join, `FROM` / `USING`, a MERGE source) uses the read action. `DO UPDATE` and MERGE branches use the update or delete action. RIGHT, FULL and CROSS joins use a derived table, as in `multiTenant`.
- Raw SQL and graph-table sources are not covered.
- **INSERT is not touched**: CASL conditions can reference columns the caller didn't set (server defaults, triggers), producing false positives and false negatives. Check inserts application-side with `ability.can("create", subject(...))` or use `multiTenant` for tenant-column injection. The exception is `INSERT OR REPLACE` into a mapped table: it deletes the conflicting row without the delete rule being checked, so it throws `RowScopeError`.
- **MySQL upserts.** `ON DUPLICATE KEY UPDATE` has no WHERE, so the update rule is part of each assignment, and an assignment runs on the row as the ones before it left it. An assignment to a column the rule reads has to come last, or compilation throws `RowScopeError`.
- **`ability` as a function** is called while a query compiles. If it returns nothing, compilation throws `RowScopeError`. A compiled query on that instance compiles again at every call.
- `UPDATE` and `DELETE` still need a WHERE or `.allRows()`; the CASL predicate does not count as one.
- **Field-level permit/forbid** (`permittedFieldsOf` → prune SELECT columns / UPDATE SET keys) is not supported: it needs schema awareness the plugin layer doesn't carry.
- **Supported ucast operators:** `eq`, `ne`, `in`, `nin`, `gt`, `gte`, `lt`, `lte`, `and`, `or`, `not`. Rules using `regex`, `exists`, `elemMatch`, `all`, or `size` throw `UnsupportedCaslOperatorError` at compile time rather than silently skipping.
- A view that reads a table in `subjects` is handled as for `multiTenant` (see [Views and row scoping](#views-and-row-scoping)).

#### Without the plugin — utility path

If you'd rather opt in per query, `caslToSumakWhere` converts the current `Ability` into an `Expression<boolean>` you can drop straight into `.where(...)`:

<!-- docs:setup
import { AbilityBuilder, createMongoAbility } from "@casl/ability"
import { sumak } from "sumak"
import { pgDialect } from "sumak/pg"

const { can, build } = new AbilityBuilder(createMongoAbility)
can("read", "Post", { published: true })
const ability = build()
const db = sumak({ dialect: pgDialect(), schema })
-->

```ts
import { caslToSumakWhere } from "sumak"

const readable = caslToSumakWhere({ ability, action: "read", subject: "Post" })

db.selectFrom("posts")
  .select("id")
  .where(() => readable)
  .toSQL()
// SELECT "id" FROM "posts" WHERE ("published" = $1)
// params: [true]
```

Same converter under the hood, no plugin state, nothing to register — useful for ad-hoc admin queries or when you want an explicit authz-on/authz-off split.

#### Ordering with `multiTenant`

Register `caslAuthz` **before** `multiTenant`. The resulting SQL is `WHERE casl_where AND tenant_id = ?` — authz filters rows first, tenancy narrows further. Reversing the order still produces semantically equivalent SQL (AND commutes), but the intuitive layering is lost. The two plugins use independent idempotency flags so neither blocks the other on the recursive subquery pass.

### Other plugins

`defaults({ table: { column: () => value } })` fills a column a `values()` call left out; `validators({ table: { column: (value) => true | "message" } })` throws `ValidationError` for a bad value, and `validators({ table: true })` checks each value against its column (type, length, `oneOf`); `normalizeStrings({ table: { column: ["trim", "lower"] } })` rewrites string values (`lower`, `upper`, `trim`, `trimStart`, `trimEnd`, `emptyToNull`, `collapseWhitespace`, or a function); `debugLogger({ sink, filter, slowQueryMs, params })` logs compiled and executed queries, with parameters as types unless `params` is `"show"` or a function (see [Logging](#logging-and-sensitive-columns)).

```ts
import { defaults, normalizeStrings, sumak, validators } from "sumak"
import { pgDialect } from "sumak/pg"

const db = sumak({
  dialect: pgDialect(),
  schema,
  plugins: [
    defaults({ users: { tenant_id: () => 5 } }),
    normalizeStrings({ users: { email: ["trim", "lower"] } }),
    validators({
      users: { name: (v) => (typeof v === "string" && v.length > 0) || "name is required" },
    }),
  ],
})

db.insertInto("users")
  .values({ name: "Alice", tenant_id: 5, email: "  ALICE@Example.com " })
  .toSQL()
// INSERT INTO "users" ("name", "tenant_id", "email") VALUES ($1, $2, $3)
// params: ["Alice",5,"alice@example.com"]
```

### Combining plugins

<!-- docs:setup
const currentTenantId = 7
-->

```ts norun
import {
  audit,
  caslAuthz,
  multiTenant,
  queryLimit,
  softDelete,
  subjectType,
  sumak,
  withSchema,
} from "sumak"
import { pgDialect } from "sumak/pg"

const db = sumak({
  dialect: pgDialect(),
  schema,
  plugins: [
    withSchema("public"),
    softDelete({ tables: ["users"] }),
    audit({ tables: ["users"] }),
    caslAuthz({ ability, subjects: { users: "User", posts: "Post" } }),
    multiTenant({ tables: ["users", "posts"], tenantId: () => currentTenantId }),
    subjectType({ tables: { users: "User", posts: "Post" } }),
    queryLimit({ maxRows: 5000 }),
  ],
})
```

> Plugins are plain factory functions (`softDelete(...)`, `audit(...)`, …) — no `new` keyword, no class imports. The plugin classes are internal. `db.use(...plugins)` returns a new instance with more plugins and leaves the original untouched.

### Request context

`db.withContext(value)` returns an instance on the same driver that carries a value for one request. Make one per request and keep one `db`:

```ts
import { multiTenant, sumak } from "sumak"
import { pgDialect } from "sumak/pg"

const app = sumak({
  dialect: pgDialect(),
  schema,
  plugins: [multiTenant({ tables: ["users"], tenantId: (ctx) => ctx.tenantId })],
})
const mine = app.withContext({ tenantId: 7 })

mine.selectFrom("users").select("id").toSQL()
// SELECT "id" FROM "users" WHERE ("tenant_id" = $1)
// params: [7]
```

- The functions `tenantId`, `ability`, `userId` and those of `defaults` receive it. Hooks read `ctx.context`, listeners `event.context`.
- Transactions, `use()` and `withSchema()` keep it.
- A compiled query keeps the context of the instance it was compiled on. Bind it to another one with `mine.prepared(query)`.
- A `log` function gets the value as it is, so do not print it whole if it holds a secret.

## Hooks

<!-- docs:use instances -->

```ts norun
// Query logging
db.hook("query:after", (ctx) => {
  console.log(`[SQL] ${ctx.query.sql}`)
})

// Modify the AST before compilation
db.hook("select:before", (ctx) => {
  // Inspect or adjust the root query: tags, logging, tracing.
})

// Transform results
db.hook("result:transform", (rows) => {
  return rows.map((row) => ({ ...row, seenAt: Date.now() }))
})

// Unregister
const off = db.hook("query:before", (ctx) => undefined)
off()
```

Hooks can also be given at construction: `sumak({ hooks: { "query:after": handler } })`.

Order inside `db.compile()`: the typed before-hook (`select:before`, `insert:before`, `update:before` or `delete:before`), then `query:before`; then your rewrite rules, the plugins, normalization and the check that UPDATE and DELETE have a WHERE; then the printer, then `query:after`. A before-hook gets the statement as it was built. It does not see the predicates plugins add, and the plugins run on whatever it returns, so a hook cannot take a plugin's predicate off. `query:after` gets the final node and SQL. `result:transform` runs on the rows after the query.

Hooks fire once, for the root statement. Subqueries, CTEs and the embedded SELECT of a `CREATE VIEW` are not passed to them, so do not use a hook for tenant isolation: use [`multiTenant`](#multitenant), a plugin, which rewrites every level.

---

## Transactions

### `db.transaction()` — scoped execution (needs a driver)

When a `Driver` is configured (see [Executing Queries](#executing-queries-driver)), wrap a block of work in a real transaction. It commits when the callback resolves and rolls back when it throws. The callback gets the same typed object, bound to the transaction's connection:

```ts norun
const user = await db.transaction(async (trx) => {
  const created = await trx
    .insertInto("users")
    .values({ name: "Alice", email: "alice@example.com" })
    .returning("id")
    .one()
  await trx.insertInto("posts").values({ userId: created.id, title: "Hello" }).exec()
  return created
})
```

Pass isolation, read-only and dialect-specific options as the second argument:

```ts norun
await db.transaction(
  async (trx) => {
    await trx.selectFrom("users").select("id").many()
  },
  { isolation: "SERIALIZABLE", readOnly: true },
)
```

The options reach the driver, or the call throws before anything is sent. An option the dialect cannot honour is an error: `isolation` on SQLite, `deferrable` outside PostgreSQL, `consistentSnapshot` outside MySQL, `readOnly` on SQLite and SQL Server, `locking` outside SQLite. SQLite transactions begin with `BEGIN IMMEDIATE` unless `locking` says otherwise. `{ signal }` takes an `AbortSignal`: when it fires, the call rejects with `AbortError` and the transaction does not commit. `{ timeoutMs }` limits the whole transaction, the wait for a connection included.

**Nesting is a savepoint.** `transaction()` called on the callback's instance opens a savepoint on the same connection. If the inner callback throws, sumak rolls back to the savepoint and rethrows; catch the error in the outer callback to keep the outer work. A nested call takes no options: set them on the outermost `db.transaction()`.

```ts norun
await db.transaction(async (trx) => {
  await trx.insertInto("users").values({ name: "Alice", email: "alice@example.com" }).exec()
  try {
    await trx.transaction(async (inner) => {
      await inner.insertInto("posts").values({ userId: 1, title: "Hello" }).exec()
      throw new Error("undo only the post")
    })
  } catch (error) {
    console.warn(error)
  }
})
```

**Use the callback's instance.** Inside the callback, send every statement through `trx`, never the outer `db`. A handle used after its block ended throws `TransactionClosedError`. On a single-connection driver the outer `db` waits for the transaction to end, so awaiting it inside the callback never returns. Statements through `trx` run one at a time, in the order they were called, even under `Promise.all`. If the COMMIT or ROLLBACK fails, the connection is discarded; the error you threw is the one you get, and the ROLLBACK failure is on its `rollbackError`.

**One connection without a transaction.** `db.connection(fn)` pins a connection for the callback and sends nothing of its own. Use it for session state: `SET`, advisory locks, temporary tables. Inside a transaction it returns the transaction's instance. A handle used after the block throws `ConnectionClosedError`.

```ts norun
await db.connection(async (conn) => {
  await conn.raw`SET search_path TO tenant_42`.exec()
  return conn.selectFrom("users").select("id").many()
})
```

**After a deadlock.** A deadlock, a serialization failure or a lock wait timeout of MySQL ends the transaction: no further statement is sent, and `db.transaction()` rejects with that error even if the callback caught it.

**Several connections.** A pooled driver may send each call over another connection, so `db.transaction()` needs its `transaction()` method and `db.connection()` its `pin()`. A driver with `connection: "single"` needs neither. `neonHttpDriver` and `d1Driver` have neither and refuse both calls; there `db.batch()` is what is atomic. The other drivers in `sumak/drivers/*` have what they need; for your own see [Writing a driver](#writing-a-driver). A compiled query built outside the block must go through `trx.prepared(query)` (see [Compiled Queries](#compiled-queries)).

### Retry

`retry` runs the callback again after a deadlock or a serialization failure, each time in a new transaction with a new `trx`:

```ts norun
await db.transaction(
  async (trx) => {
    await trx
      .update("posts")
      .set({ views: 1 })
      .where(({ posts }) => posts.id.eq(1))
      .exec()
  },
  { isolation: "SERIALIZABLE", retry: { attempts: 3, backoffMs: (n) => 20 * 2 ** n } },
)
```

- `attempts` counts every run, the first included. `backoffMs` is the wait before the next one; the default is the function above.
- Any other error is thrown at once. The error of the last run has `attempts`.
- `signal` and `timeoutMs` cover all runs together.
- The callback must be safe to run twice. Put mails, queues and other side effects in `afterCommit()`.

### After the outcome

`trx.afterCommit(fn)` runs after COMMIT, and `trx.afterRollback(fn)` after a rollback, before `db.transaction()` settles and one at a time in the order you gave them:

<!-- docs:setup
const mailer = { welcome: async (address: string) => void address }
-->

```ts norun
await db.transaction(async (trx) => {
  await trx.insertInto("users").values({ name: "Ada", email: "ada@example.com" }).exec()
  trx.afterCommit(() => mailer.welcome("ada@example.com"))
})
```

- A nested transaction that rolls back drops its `afterCommit()` callbacks and runs its `afterRollback()` ones. One that succeeds leaves both to the transaction around it.
- When the connection is lost during COMMIT neither runs, because the outcome is not known.
- A callback that throws changes nothing about the transaction. The error goes to `onQuery` as an `error` event with `txPhase` `"after-commit"` or `"after-rollback"`, and to `console.error` when there is no listener.

### A transaction you end yourself

`db.startTransaction(options)` returns the transaction as an object, for code that does not fit in one callback:

```ts norun
await using trx = await db.startTransaction()

await trx.insertInto("users").values({ name: "Ada", email: "ada@example.com" }).exec()
await trx.savepoint("post")
await trx.insertInto("posts").values({ userId: 1, title: "Hello" }).exec()
await trx.rollbackTo("post")
await trx.commit()
```

```sql
BEGIN
INSERT INTO "users" ("name", "email") VALUES ($1, $2)
SAVEPOINT "post"
INSERT INTO "posts" ("userId", "title") VALUES ($1, $2)
ROLLBACK TO SAVEPOINT "post"
COMMIT
```

- It has `commit()`, `rollback()`, `savepoint(name)`, `rollbackTo(name)` and `release(name)`. SQL Server has no release, so nothing is sent there.
- With `await using`, leaving the block without `commit()` or `rollback()` rolls back. Without it, always call one: the connection is held until then.
- After either, every call rejects with `TransactionClosedError`.
- It takes the options of `db.transaction()` except `retry`, and cannot begin inside a transaction.
- A savepoint name is letters, digits and underscores, and does not start with `sumak_sp_`.

### Session settings for row level security

`settings` sets values for one transaction, right after BEGIN. A policy in the database can read them:

```ts norun
const titles = await db.transaction((trx) => trx.selectFrom("posts").select("title").many(), {
  settings: { "app.tenant_id": 7 },
})
```

```sql
CREATE POLICY tenant ON posts
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::int);
```

|                | Sent                                                   | Read it with                             |
| -------------- | ------------------------------------------------------ | ---------------------------------------- |
| PostgreSQL     | `SELECT set_config($1, $2, true)`                      | `current_setting('app.tenant_id', true)` |
| MySQL, MariaDB | `SET @app.tenant_id = ?`                               | `@app.tenant_id`                         |
| SQL Server     | `EXEC sp_set_session_context @key = @p0, @value = @p1` | `SESSION_CONTEXT(N'app.tenant_id')`      |
| SQLite         | throws `UnsupportedDialectFeatureError`                |                                          |

- A name is two lower-case words with a dot. A value is a string, a finite number, a boolean or a bigint, and arrives as text.
- The value is gone when the transaction ends, so the next user of the connection does not see it. On PostgreSQL it then reads as an empty string, which is why the policy has `nullif`.
- The owner of the table and superusers bypass a policy: connect as another role, or use `FORCE ROW LEVEL SECURITY`.

### Lower-level TCL builders

The `tx` builders create transaction-control statements for the dialect. Same idea as DDL: sumak builds the SQL and your driver runs it. `db.compile(node)` takes these nodes and query nodes.

```ts
import { tx } from "sumak"

db.compile(tx.begin())
// { sql: "BEGIN", params: [] }

db.compile(tx.begin({ isolation: "SERIALIZABLE", readOnly: true }))
// { sql: "BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY", params: [] }

db.compile(tx.begin({ isolation: "SERIALIZABLE", readOnly: true, deferrable: true }))
// { sql: "BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY DEFERRABLE", params: [] }

db.compile(tx.commit()) // COMMIT
db.compile(tx.rollback()) // ROLLBACK
db.compile(tx.commit({ chain: true })) // COMMIT AND CHAIN

db.compile(tx.savepoint("sp1")) // SAVEPOINT "sp1"
db.compile(tx.releaseSavepoint("sp1")) // RELEASE SAVEPOINT "sp1"
db.compile(tx.rollbackTo("sp1")) // ROLLBACK TO SAVEPOINT "sp1"

// MySQL and SQL Server style explicit SET TRANSACTION
db.compile(tx.setTransaction({ isolation: "READ COMMITTED" }))
// SET TRANSACTION ISOLATION LEVEL READ COMMITTED
```

### Dialect-specific options

```ts
import { tx } from "sumak"

mysqlDb.compile(tx.begin({ consistentSnapshot: true, readOnly: true }))
// START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY

// or DEFERRED / EXCLUSIVE
sqliteDb.compile(tx.begin({ locking: "IMMEDIATE" }))
// BEGIN IMMEDIATE

mssqlDb.compile(tx.setTransaction({ isolation: "SNAPSHOT" }))
// SET TRANSACTION ISOLATION LEVEL SNAPSHOT
```

### Dialect differences

|                   | PostgreSQL            | MySQL                       | SQLite                                   | SQL Server           |
| ----------------- | --------------------- | --------------------------- | ---------------------------------------- | -------------------- |
| Begin             | `BEGIN`               | `START TRANSACTION`         | `BEGIN`                                  | `BEGIN TRANSACTION`  |
| Isolation level   | Inline in BEGIN       | `SET TRANSACTION`           | Not supported                            | `SET TRANSACTION`    |
| Access mode       | Inline in BEGIN       | Inline in START TRANSACTION | Not supported                            | Not supported        |
| SQLite locking    | -                     | -                           | `BEGIN DEFERRED / IMMEDIATE / EXCLUSIVE` | -                    |
| Savepoint         | `SAVEPOINT x`         | `SAVEPOINT x`               | `SAVEPOINT x`                            | `SAVE TRANSACTION x` |
| Release savepoint | `RELEASE SAVEPOINT x` | `RELEASE SAVEPOINT x`       | `RELEASE SAVEPOINT x`                    | Not supported        |
| Commit            | `COMMIT`              | `COMMIT`                    | `COMMIT`                                 | `COMMIT TRANSACTION` |

MariaDB prints the MySQL column.

---

## Executing Queries (Driver)

By default, sumak just builds SQL and you execute it. Pass a `Driver` to `sumak({ …, driver })` and every builder gets async execute methods. The `sumak/drivers/*` entries adapt the common clients, listed below. With `pg`:

```ts
import { Pool } from "pg"
import { sumak } from "sumak"
import { pgDriver } from "sumak/drivers/pg"
import { pgDialect } from "sumak/pg"

const pool = new Pool({ connectionString: process.env.DATABASE_URL })
const live = sumak({ dialect: pgDialect(), schema, driver: pgDriver(pool) })
```

<!-- driver-table:start -->

| Entry                          | Factory               | Database                   | Client                                                            |
| ------------------------------ | --------------------- | -------------------------- | ----------------------------------------------------------------- |
| `sumak/drivers/pg`             | `pgDriver`            | PostgreSQL                 | `pg` `^8.11.0`, `pg-cursor` `^2.10.0`, `pg-copy-streams` `>=6 <8` |
| `sumak/drivers/postgres-js`    | `postgresJsDriver`    | PostgreSQL                 | `postgres` `^4.1.1`                                               |
| `sumak/drivers/neon-http`      | `neonHttpDriver`      | Neon (PostgreSQL)          | `@neondatabase/serverless` `^1.0.0`                               |
| `sumak/drivers/pglite`         | `pgliteDriver`        | PGlite                     | `@electric-sql/pglite` `>=0.3.0 <0.7`                             |
| `sumak/drivers/mysql2`         | `mysql2Driver`        | MySQL, MariaDB             | `mysql2` `^3.16.0`                                                |
| `sumak/drivers/better-sqlite3` | `betterSqlite3Driver` | SQLite                     | `better-sqlite3` `>=12 <14`                                       |
| `sumak/drivers/node-sqlite`    | `nodeSqliteDriver`    | SQLite                     | `node:sqlite`, Node.js 22.13 or newer                             |
| `sumak/drivers/bun-sql`        | `bunSqlDriver`        | PostgreSQL, MySQL, MariaDB | `Bun.SQL`, Bun 1.5 or newer                                       |
| `sumak/drivers/bun-sqlite`     | `bunSqliteDriver`     | SQLite                     | `bun:sqlite`, Bun 1.3 or newer                                    |
| `sumak/drivers/d1`             | `d1Driver`            | Cloudflare D1              | a D1 binding of a Cloudflare Worker                               |
| `sumak/drivers/libsql`         | `libsqlDriver`        | libSQL, Turso              | `@libsql/client` `^0.18.0`                                        |
| `sumak/drivers/mssql`          | `mssqlDriver`         | SQL Server                 | `mssql` `>=11 <13`                                                |

<!-- driver-table:end -->

Install the client yourself: sumak has no dependencies. The ranges are optional peer dependencies, and CI runs each driver with the oldest and the newest version of its range.

On SQL Server, pass the `mssql` module as `types` and every parameter that meets a known column is bound as that column's type (`VarChar(n)`, `DateTime2`, `BigInt`, `Decimal(p, s)`), so a `datetime2` keeps its milliseconds and an index on a `varchar` column stays usable. A value the column type would cut or round (41 characters for a `varchar(40)`) is bound untyped. The types are in `CompiledQuery.paramTypes`:

```ts
import sql from "mssql"
import { mssqlDriver } from "sumak/drivers/mssql"

const driver = mssqlDriver(await sql.connect(process.env.DATABASE_URL!), { types: sql })
```

### Drivers

| Factory               | `db.transaction()`   | `.stream()`   | A signal or `timeoutMs` stops the statement                                     | `settings` | `db.copyInto()` sends                               |
| --------------------- | -------------------- | ------------- | ------------------------------------------------------------------------------- | ---------- | --------------------------------------------------- |
| `pgDriver`            | yes                  | with `cursor` | yes with a pool; a client needs `cancelClient`                                  | yes        | `COPY` with `copyFrom`, else `INSERT`               |
| `postgresJsDriver`    | yes                  | yes           | yes                                                                             | yes        | `COPY`                                              |
| `neonHttpDriver`      | no, use `db.batch()` | no            | the call rejects, the statement can run on                                      | no         | `INSERT`                                            |
| `pgliteDriver`        | yes                  | no            | no, a statement refuses `timeoutMs`                                             | yes        | `INSERT`                                            |
| `mysql2Driver`        | yes                  | yes           | with `cancelConnection`                                                         | yes        | `INSERT`                                            |
| `betterSqlite3Driver` | yes                  | yes           | no, a statement refuses `timeoutMs`                                             | no         | `INSERT`                                            |
| `nodeSqliteDriver`    | yes                  | yes           | no, a statement refuses `timeoutMs`                                             | no         | `INSERT`                                            |
| `bunSqlDriver`        | yes                  | no            | yes on PostgreSQL; on MySQL and MariaDB the call rejects, the statement runs on | yes        | `COPY` on PostgreSQL, `INSERT` on MySQL and MariaDB |
| `bunSqliteDriver`     | yes                  | yes           | no, a statement refuses `timeoutMs`                                             | no         | `INSERT`                                            |
| `d1Driver`            | no, use `db.batch()` | no            | no, a statement refuses `timeoutMs`                                             | no         | `INSERT`                                            |
| `libsqlDriver`        | yes                  | no            | no, a statement refuses `timeoutMs`                                             | no         | `INSERT`                                            |
| `mssqlDriver`         | yes                  | yes           | yes                                                                             | yes        | `INSERT`                                            |

The drivers for PostgreSQL, MySQL and MariaDB take the four standard isolation levels, `mssqlDriver` also `SNAPSHOT`, and those for SQLite none.

What a driver cannot do throws `UnsupportedDriverFeatureError` before anything is sent. [Runtime guarantees](./docs/runtime-guarantees.md) says what happens to the statement and to the connection after an abort, a time limit, a failed ROLLBACK or a `break`, for each driver.

### Driver options

The second argument of the factory. `neonHttpDriver`, `d1Driver` and `libsqlDriver` have none.

| Driver                                  | Option             | Default                           | What it does                                                                                |
| --------------------------------------- | ------------------ | --------------------------------- | ------------------------------------------------------------------------------------------- |
| pg                                      | `cursor`           | none                              | The default export of `pg-cursor`, for `.stream()`                                          |
| pg                                      | `copyFrom`         | none                              | `from` of `pg-copy-streams`, for `db.copyInto()`                                            |
| pg                                      | `namedStatements`  | `{ max: 256 }`                    | Prepared statements kept on each connection; `false` for a pooler that does not follow them |
| pg                                      | `cancel`           | none                              | `"local"` only stops waiting; needed behind PgBouncer                                       |
| pg                                      | `cancelClient`     | a pool: a client with its options | Makes the client that cancels a statement                                                   |
| postgres-js                             | `prepare`          | `false`                           | Keeps prepared statements; not behind a pooler that does not follow them                    |
| mysql2                                  | `cancelConnection` | none                              | Opens the connection that sends `KILL QUERY`                                                |
| better-sqlite3, node-sqlite, bun-sqlite | `foreignKeys`      | `true`                            | Whether SQLite enforces foreign keys                                                        |
| better-sqlite3, node-sqlite, bun-sqlite | `statementCache`   | `128`                             | Prepared statements kept; `0` keeps none                                                    |
| mssql                                   | `types`            | none                              | The `mssql` module; binds a parameter as the type of its column                             |
| every driver with options               | `init(connection)` | none                              | Runs once on each connection, before its first statement                                    |

```ts norun
import Database from "better-sqlite3"
import { betterSqlite3Driver } from "sumak/drivers/better-sqlite3"

const driver = betterSqlite3Driver(new Database("app.db"), {
  statementCache: 500,
  init: (connection) => connection.exec("PRAGMA journal_mode = WAL"),
})
```

A connection `init` fails on is not used, and the statement that needed it rejects. On SQL Server send a `SET` in `init` with `connection.request().batch!(...)`: `query()` undoes it. On postgres-js and bun-sql `init` costs one more round trip for every call, because the client does not say which connection it lends.

### postgres.js

```ts norun
import postgres from "postgres"
import { sumak } from "sumak"
import { postgresJsDriver } from "sumak/drivers/postgres-js"
import { pgDialect } from "sumak/pg"

const sql = postgres(process.env.DATABASE_URL!)
const db = sumak({ dialect: pgDialect(), driver: postgresJsDriver(sql), schema })
```

- Do not give the client a `transform` that renames columns: sumak reads the rows by the names it printed. Use [`casing` or `.name()`](#schema) in the schema.
- Your own parsers for `date`, `timestamp` and `interval` are not used.

### Neon over HTTP

```ts norun
import * as neon from "@neondatabase/serverless"
import { sumak } from "sumak"
import { neonHttpDriver } from "sumak/drivers/neon-http"
import { pgDialect } from "sumak/pg"

const sql = neon.neon(process.env.DATABASE_URL!)
const db = sumak({ dialect: pgDialect(), driver: neonHttpDriver(sql), schema })
const [, users] = await db.batch([
  db.insertInto("users").values({ name: "Ada", email: "ada@example.com" }),
  db.selectFrom("users").select("id", "name"),
])
```

- Every statement is one HTTP request. `db.batch()` is one request too, and runs as a transaction.
- `db.transaction()`, `db.connection()` and `.stream()` throw and send nothing. For those, connect to Neon with `pgDriver` or `postgresJsDriver`.

### PGlite

PostgreSQL inside the process, for tests and local apps:

```ts norun
import { PGlite } from "@electric-sql/pglite"
import { sumak } from "sumak"
import { pgliteDriver } from "sumak/drivers/pglite"
import { pgDialect } from "sumak/pg"

const db = sumak({ dialect: pgDialect(), driver: pgliteDriver(new PGlite("./pgdata")), schema })
```

- It is one connection: while a transaction is open, a call on `db` waits for it.
- No `.stream()` and no `timeoutMs` on a statement. A signal is read before a statement starts.

### SQLite in Node and Bun

Both runtimes bring a SQLite client, so there is nothing to install:

```ts norun
import { DatabaseSync } from "node:sqlite"

import { sumak } from "sumak"
import { nodeSqliteDriver } from "sumak/drivers/node-sqlite"
import { sqliteDialect } from "sumak/sqlite"

const driver = nodeSqliteDriver(new DatabaseSync("app.db"))
const db = sumak({ dialect: sqliteDialect(), driver, schema })
```

<!-- docs:file bun-sqlite-types.d.ts
declare module "bun:sqlite" {
  export const Database: new (path?: string) => any
}
-->
<!-- docs:setup
import "./bun-sqlite-types"
-->

```ts norun
import { Database } from "bun:sqlite"

import { sumak } from "sumak"
import { bunSqliteDriver } from "sumak/drivers/bun-sqlite"
import { sqliteDialect } from "sumak/sqlite"

const driver = bunSqliteDriver(new Database("app.db"))
const db = sumak({ dialect: sqliteDialect(), driver, schema })
```

- The clients are synchronous: a statement blocks the event loop, and `timeoutMs` on one is refused.
- A `bigint()` column is read exactly. For an integer past 2^53 in a raw statement, `node:sqlite` throws `ERR_OUT_OF_RANGE` and `bun:sqlite` rounds.
- Other statements may run while a stream is open. `betterSqlite3Driver` refuses them.

### Bun.SQL

For PostgreSQL, MySQL and MariaDB. The URL decides which, and the dialect of `sumak()` must be the same:

<!-- docs:file node_modules/bun/index.d.ts
export const SQL: new (url: string, options?: any) => any
-->

```ts norun
import { SQL } from "bun"
import { sumak } from "sumak"
import { bunSqlDriver } from "sumak/drivers/bun-sql"
import { mysqlDialect } from "sumak/mysql"

const sql = new SQL("mysql://localhost/app")
const db = sumak({ dialect: mysqlDialect(), driver: bunSqlDriver(sql), schema })
```

- No `.stream()`: `Bun.SQL` has no cursors.
- On MySQL and MariaDB `affected` of an UPDATE counts the rows that changed. Give the client `foundRows: true` to count the rows that matched, as `mysql2Driver` does.
- For SQLite use `bunSqliteDriver`.

### Cloudflare D1

```ts norun
import { sumak } from "sumak"
import { d1Driver } from "sumak/drivers/d1"
import type { D1Binding } from "sumak/drivers/d1"
import { sqliteDialect } from "sumak/sqlite"

export default {
  async fetch(_request: Request, env: { DB: D1Binding }): Promise<Response> {
    const db = sumak({ dialect: sqliteDialect(), driver: d1Driver(env.DB), schema })
    const [, users] = await db.batch([
      db.insertInto("users").values({ name: "Ada", email: "ada@example.com" }),
      db.selectFrom("users").select("id", "name"),
    ])
    return Response.json(users)
  },
}
```

- `db.batch()` is atomic. `db.transaction()`, `db.startTransaction()`, `db.connection()`, `.stream()` and `timeoutMs` are refused.
- A statement binds at most 100 parameters. `db.insertMany()` splits its rows by that and sends one batch.
- D1 cannot hold an exact integer past 2^53 in a result or a parameter: a `bigint` parameter throws `InvalidParameterError`, a result with a `bigint()` column throws `ResultDecodeError`. Store such numbers as text.
- `affected` includes the rows that triggers and cascades wrote.
- Write migrations with `sumak migrate generate` and apply the files with `wrangler d1 migrations apply`. `applyMigration()` in a Worker needs `{ transaction: false, lock: false }` and cannot rebuild a table.

### libSQL and Turso

```ts norun
import * as libsql from "@libsql/client"
import { sumak } from "sumak"
import { libsqlDriver } from "sumak/drivers/libsql"
import { sqliteDialect } from "sumak/sqlite"

const client = libsql.createClient({ url: "file:app.db", intMode: "bigint" })
const db = sumak({ dialect: sqliteDialect(), driver: libsqlDriver(client), schema })
```

- Always pass `intMode: "bigint"`. A small integer still arrives as a number and a large one is exact; without it, a result with an integer past 2^53 rejects.
- One call runs at a time: while a transaction is open, a call on `db` waits for it.
- No `.stream()`, no `timeoutMs` on a statement, and `locking: "EXCLUSIVE"` is refused.
- With the URL of a server (`libsql:`, `http:`, `ws:`) each statement outside a transaction has its own connection. `db.connection()` is refused there, and a `PRAGMA` does not outlive its statement.

### Execute methods

```ts norun
// SELECT
const users = await db.selectFrom("users").select("id", "name").many() // Row[]
const user = await db
  .selectFrom("users")
  .select("id", "name")
  .where(({ users }) => users.id.eq(1))
  .one() // Row; NotFoundError for no row, TooManyRowsError for more than one
const found = await db
  .selectFrom("users")
  .select("id", "name")
  .where(({ users }) => users.id.eq(1))
  .first() // Row | null

// INSERT / UPDATE / DELETE without RETURNING
const result = await db
  .insertInto("users")
  .values({ name: "Alice", email: "alice@example.com" })
  .exec() // { affected }, plus insertId on MySQL and SQLite

// With RETURNING (PostgreSQL, SQLite; SQL Server prints OUTPUT)
const rows = await db
  .insertInto("users")
  .values({ name: "Alice", email: "alice@example.com" })
  .returningAll()
  .many()
```

Every execute method takes `{ signal, timeoutMs, label }` (see [Time limits and cancelling](#time-limits-and-cancelling)). Without a driver, `.many()` / `.one()` / `.first()` / `.exec()` throw `MissingDriverError`; `.toSQL()` still works.

`.many()`, `.one()` and `.first()` on an INSERT, UPDATE, DELETE or MERGE need `returning()` or `returningAll()`. Without it the call is a type error, and a JavaScript caller gets `NoReturningError` before anything is sent: `INSERT without RETURNING has no rows; use .exec()`. `.one()` throws `NotFoundError` for no row and `TooManyRowsError` for more than one; `.first()` returns `null` for no row.

`.exec()` on an INSERT also returns `insertId` on MySQL and SQLite: the generated id of a plain INSERT (no conflict clause) that inserted a row. A multi-row insert reports the first id on MySQL and the last on SQLite. It is a `number` when it is a safe integer and a `bigint` otherwise; mysql2 reads ids above 2^53 exactly only when the pool sets `supportBigNumbers` and `bigNumberStrings`. PostgreSQL and SQL Server have no `insertId` (the type has no such member): use `.returning()` there, or `.returning()` on SQLite when every id of a multi-row insert is needed.

`.first()` on a SELECT without a limit adds a limit of 1 and `.one()` one of 2, so neither reads a whole table to return one row. An explicit `.limit()` is kept, and a set operation is sent as written. `.toSQL()` still prints the query without the limit; compiled queries and `db.prepared()` do the same.

### Checking rows

`.validateWith(schema)` passes every row through a [Standard Schema](https://standardschema.dev) (Zod, Valibot, ArkType, or one from [`sumak/validate`](#validators-from-the-schema)). The row becomes what the schema returns, in value and type.

```ts norun
import { z } from "zod"

const rows = await db
  .selectFrom("users")
  .select("id", "age")
  .validateWith(z.object({ id: z.number(), age: z.number().nullable() }))
  .many()
```

It is on selects, on writes with `returning()` and on `db.raw`, and runs after decoding and the result plugins. A row that does not fit throws `ResultValidationError` with `rowIndex` and `issues`. On a write the statement has already run by then: use a transaction to undo it. `.exec()` and a query used as a subquery are not checked.

### Streaming rows

`.stream()` reads the rows in batches, so a large result never sits in memory:

<!-- docs:file node_modules/pg-cursor/index.d.ts
declare const Cursor: new (text: string, values?: any[], config?: any) => any
export default Cursor
-->

```ts norun
import { Pool } from "pg"
import Cursor from "pg-cursor"
import { sumak } from "sumak"
import { pgDriver } from "sumak/drivers/pg"
import { pgDialect } from "sumak/pg"

const pool = new Pool({ connectionString: process.env.DATABASE_URL })
const db = sumak({ dialect: pgDialect(), schema, driver: pgDriver(pool, { cursor: Cursor }) })

for await (const user of db.selectFrom("users").select("id", "name").stream({ batchSize: 500 })) {
  console.log(user.name)
}
```

- `batchSize` is how many rows are held at a time; the default is 100.
- A `break` stops the read and frees the connection.
- A write with `returning()` streams too. Read it to the end or put it in a transaction: outside one, a `break` may keep or undo the write.
- While a stream is open in a transaction or in `db.connection()`, another statement on it throws `InvalidQueryError`. On a single-connection driver a statement of the outer `db` inside its own loop waits for ever.
- Result plugins run on one row at a time, so a plugin with `transformResult` must declare `perRow: true`; otherwise `.stream()` throws `InvalidConfigError` when called. `dataMasking` and `subjectType` declare it.
- Compiled queries have no `.stream()`.

### Time limits and cancelling

Every method that runs a statement takes the same options:

```ts norun
const controller = new AbortController()

const rows = await db.selectFrom("users").select("id").many({
  signal: controller.signal,
  timeoutMs: 2000,
  label: "users.list",
})
```

| Option      | What it does                                                                                                                   |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `signal`    | An `AbortSignal`. When it fires the call rejects with `AbortError`.                                                            |
| `timeoutMs` | Milliseconds the call may take, the wait for a connection included. Then it rejects with `QueryTimeoutError`. `0` is no limit. |
| `label`     | Names the run in events and in the message: `statement timed out after 2000 ms (label "users.list")`.                          |

- `sumak({ defaults: { timeoutMs: 5000 } })` limits every statement that has no limit of its own. It does not limit a transaction as a whole or a migration.
- On a stream the limit is for each wait for a row, not for the whole loop.
- On `db.transaction()` it covers everything, and nothing is committed past it. `error.scope` is `"transaction"` then, and `"statement"` otherwise.

The call rejects at once. Whether the statement also stops on the server depends on the [driver](#drivers). A `pg` pool does it out of the box; mysql2 needs a way to open a second connection:

```ts norun
import * as mysql from "mysql2/promise"
import { mysql2Driver } from "sumak/drivers/mysql2"

const config = { uri: process.env.DATABASE_URL }
const driver = mysql2Driver(mysql.createPool(config), {
  cancelConnection: () => mysql.createConnection(config),
})
```

Behind PgBouncer use `pgDriver(pool, { cancel: "local" })`: the process a client knows there is not the one that runs its statement.

### Many statements in one call

`db.batch()` runs several selects and writes, all or nothing:

```ts norun
const [created, renamed] = await db.batch([
  db.insertInto("users").values({ name: "Ada", email: "ada@example.com" }).returning("id"),
  db
    .update("users")
    .set({ name: "Bob" })
    .where(({ users }) => users.id.eq(1)),
])
// created: { id: number }[], renamed: { affected: number }
```

- They go to the driver's `batch()` in one call when it has one, and else run in a transaction, or in a savepoint inside one.
- Besides `signal`, `timeoutMs` (for all of them together) and `label` it takes `isolation`, `readOnly` and `deferrable`. The last three throw inside a transaction.
- `DbError.batchIndex` is the position of the statement that failed, from 0.
- `db.raw` and compiled queries are not accepted. An empty list sends nothing.

### Many rows

`db.insertMany()` splits the rows into as few INSERTs as the parameter limit allows:

```ts norun
const people = [
  { name: "Ada", email: "ada@example.com" },
  { name: "Bob", email: "bob@example.com" },
]

const { affected } = await db.insertMany("users", people).exec()
const ids = await db.insertMany("users", people, { chunkSize: 1000 }).returning("id").many()
```

One statement runs alone; more run as `db.batch()` runs them. `chunkSize` is the most rows of one statement, and the third argument takes the run options too. There is no `insertId` and no upsert: use `insertInto().values(rows).onConflict(...)` for that.

### Rows from a stream

`db.copyInto()` takes an iterable or async iterable, for more rows than you want in memory. With `copyFrom` it uses PostgreSQL's `COPY`:

<!-- docs:file node_modules/pg-copy-streams/index.d.ts
export declare const from: (sql: string) => any
-->

```ts norun
import { Pool } from "pg"
import { from } from "pg-copy-streams"
import { sumak } from "sumak"
import { pgDriver } from "sumak/drivers/pg"
import { pgDialect } from "sumak/pg"

const pool = new Pool({ connectionString: process.env.DATABASE_URL })
const db = sumak({ dialect: pgDialect(), schema, driver: pgDriver(pool, { copyFrom: from }) })

const people = async function* () {
  for (let i = 0; i < 100_000; i++) yield { name: `User ${i}`, email: `user${i}@example.com` }
}

const { rows, method } = await db.copyInto("users", people())
// rows: 100000, method: "copy"
```

```sql
COPY "users" ("name", "email") FROM STDIN
```

- Without `copyFrom`, and on every other database, `method` is `"insert"`: INSERTs of at most 1000 rows in one transaction.
- The columns are those of the first row. A row with others throws `InvalidArgumentError`.
- Rows hold values only. An SQL expression, also one a plugin adds (`audit()` writes `CURRENT_TIMESTAMP`), throws `InvalidQueryError`.
- When the source throws, nothing is written and you get its error.
- Do not read the source from the connection you write to: both sides wait for ever.
- PostgreSQL refuses `COPY` into a table with row level security for a role the policies apply to.

### Closing

`db.close()` closes the pool or connection the driver was given. `await using` does it at the end of the block:

```ts norun
import { Pool } from "pg"
import { sumak } from "sumak"
import { pgDriver } from "sumak/drivers/pg"
import { pgDialect } from "sumak/pg"

const pool = new Pool({ connectionString: process.env.DATABASE_URL })
await using short = sumak({ dialect: pgDialect(), schema, driver: pgDriver(pool) })

await short.selectFrom("users").select("id").many()
```

Every instance on that driver then rejects with `ConnectionClosedError`. sumak does not wait for calls in flight. On the instance of a transaction or of `db.connection()`, `close()` rejects with `TransactionCloseError`.

### Writing a driver

A driver is any object with `query(sql, params)`, `execute(sql, params)` and `capabilities`. [`driverContract()`](#checking-a-driver) checks one. For a single client, declare `connection: "single"`, and sumak sends BEGIN, COMMIT and ROLLBACK itself:

```ts
import { Client } from "pg"
import type { Driver } from "sumak"

const client = new Client({ connectionString: process.env.DATABASE_URL })
await client.connect()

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
  async query(sql, params) {
    const result = await client.query(sql, [...params])
    return result.rows
  },
  async execute(sql, params) {
    const result = await client.query(sql, [...params])
    return { affected: result.rowCount ?? 0 }
  },
}
```

sumak refuses what `capabilities` rules out, with `UnsupportedDriverFeatureError` and before anything is sent. So a driver never has to ignore an option.

| Capability        | Values                                                                                                                                         |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `dialect`         | `"pg"`, `"mysql"`, `"sqlite"` or `"mssql"`; must be the dialect of `sumak()`                                                                   |
| `transactions`    | `"interactive"`: `db.transaction()` works. `"batch"`: only `batch()` is atomic. `"none"`                                                       |
| `savepoints`      | whether a nested `transaction()` works                                                                                                         |
| `isolation`       | the isolation levels a transaction can ask for                                                                                                 |
| `stream`          | `false`; `"exclusive"`: no other statement on the connection while a stream is open; `"interleaved"`: others may run                           |
| `cancel`          | `"server"`: a signal stops the statement on the database. `"local"`: the call rejects, the statement runs on. `"none"`: `timeoutMs` is refused |
| `namedStatements` | whether `options.statementName` keeps a prepared statement                                                                                     |
| `settings`        | whether `transaction()` applies `options.settings`                                                                                             |
| `copy`            | whether there is a `copy()`                                                                                                                    |
| `maxParameters`   | optional: the most values one statement may bind, when the client allows fewer than the database                                               |
| `integers`        | optional: `"safe"` when the client reads no integer past 2^53 exactly; a `bigint()` column that holds one then throws                          |

`sumak()` throws `InvalidConfigError` when they are missing, are for another dialect, or promise a method the driver lacks.

The other members are optional:

| Member                                         | What it is for                                                                 |
| ---------------------------------------------- | ------------------------------------------------------------------------------ |
| `name`                                         | the driver's name in messages                                                  |
| `transaction(fn, options)`, `pin(fn, options)` | a pool: one connection for a transaction, or without one                       |
| `stream(sql, params, options)`                 | `.stream()`; `options.batchSize` is always set                                 |
| `batch(statements, options)`                   | runs every statement or none, for `db.batch()` and `db.insertMany()`           |
| `copy(sql, chunks, options)`                   | sends the text of a `COPY … FROM STDIN` and returns the number of rows         |
| `errorInfo(error)`                             | says where the client keeps the code, constraint, table and column of an error |
| `close()`                                      | called once by `db.close()`                                                    |

Reject with the client's own error; sumak makes the `DbError`. `options.signal` also carries the time limit, so a driver needs no timer, and `withSignal(options?.signal, promise)` rejects when it fires.

For a pool, `query` and `execute` may use any connection, so the driver also implements `transaction(fn, options)`. It checks out one connection, begins with **every** option or rejects before sending anything, calls `fn` once with a driver bound to that connection, commits when `fn` resolves, rolls back when it rejects, and releases the connection. A connection whose COMMIT or ROLLBACK failed is destroyed, not released. `pin(fn, options)` does the same without a transaction, for `db.connection()` and the migration lock.

```ts
import { Pool } from "pg"
import type { Driver } from "sumak"

const pool = new Pool({ connectionString: process.env.DATABASE_URL })

function on(target: Pick<Pool, "query">): Driver {
  return {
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
    async query(sql, params) {
      const result = await target.query(sql, [...params])
      return result.rows
    },
    async execute(sql, params) {
      const result = await target.query(sql, [...params])
      return { affected: result.rowCount ?? 0 }
    },
  }
}

const pooled: Driver = {
  ...on(pool),
  transaction: async (fn, options) => {
    if (options.deferrable || options.consistentSnapshot || options.locking) {
      throw new Error("this driver does not support that transaction option")
    }
    const client = await pool.connect()
    let discard = false
    try {
      const mode = [
        options.isolation && `ISOLATION LEVEL ${options.isolation}`,
        options.readOnly !== undefined && (options.readOnly ? "READ ONLY" : "READ WRITE"),
      ]
        .filter(Boolean)
        .join(" ")
      await client.query(`BEGIN ${mode}`)
      const value = await fn(on(client))
      await client.query("COMMIT")
      return value
    } catch (error) {
      try {
        await client.query("ROLLBACK")
      } catch {
        discard = true
      }
      throw error
    } finally {
      client.release(discard)
    }
  },
}
```

This sketch ignores `options.signal` and a COMMIT that fails halfway; the shipped drivers handle both.

### Query events

`onQuery` gets an event at the start of every driver call and one at its end or error:

```ts norun
import { sumak } from "sumak"
import { pgDialect } from "sumak/pg"

const db = sumak({
  dialect: pgDialect(),
  driver,
  schema,
  onQuery: (event) => {
    if (event.phase === "end") console.log(event.operation, event.tables, event.durationMs)
  },
})
```

| Field                                         | Value                                                                                                                                                                                                                  |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `phase`, `kind`                               | `"start"`, `"end"` or `"error"`; `"query"`, `"execute"` or `"transaction"`                                                                                                                                             |
| `sql`, `params`, `sensitiveParams`            | the text sent, the **raw** values, the positions of the sensitive ones                                                                                                                                                 |
| `engine`                                      | `"pg"`, `"mysql"`, `"mariadb"`, `"sqlite"` or `"mssql"`                                                                                                                                                                |
| `operation`, `table`, `tables`                | `SELECT`, `INSERT`, `BEGIN`, ...; the first table; each table once. Read from the query, so raw SQL has no `operation`                                                                                                 |
| `id`, `txId`, `depth`, `attempt`              | the call; the call of its BEGIN; 0 outside a transaction and one more per level; which run of the transaction, from 1 (see [Retry](#retry))                                                                            |
| `txPhase`                                     | on a transaction event: `"begin"`, `"commit"` or `"rollback"`; `"after-commit"` or `"after-rollback"` on the `error` event of a [callback](#after-the-outcome) that threw, which has no start event and an empty `sql` |
| `context`                                     | what [`db.withContext()`](#request-context) was given                                                                                                                                                                  |
| `label`, `crossTenantReason`                  | from `.label()` and `.crossTenant()`                                                                                                                                                                                   |
| `durationMs`, `rowCount`, `affected`, `error` | on the end or error event                                                                                                                                                                                              |

What a listener throws or rejects with goes to `onQueryError` and never reaches the query. Without `onQueryError` it is printed once per listener.

A histogram of query times, with the names of the OpenTelemetry database conventions:

```ts
import type { OnQueryListener } from "sumak"

interface Histogram {
  record: (seconds: number, attributes: Record<string, string>) => void
}

function queryMetrics(duration: Histogram): OnQueryListener {
  return (event) => {
    if (event.phase === "start" || event.kind === "transaction") return
    const attributes: Record<string, string> = { "db.system.name": "postgresql" }
    if (event.operation) attributes["db.operation.name"] = event.operation
    if (event.tables.length === 1) attributes["db.collection.name"] = event.tables[0]!
    if (event.phase === "error") {
      attributes["error.type"] = event.error instanceof Error ? event.error.name : "_OTHER"
    }
    duration.record(event.durationMs / 1000, attributes)
  }
}
```

### Labels

`.label(name)` names a statement in its events, and the run option `{ label }` wins over it. `sqlComments: true` also sends the label to the database:

```ts norun
const byId = db
  .selectFrom("users")
  .select("id")
  .where(({ users }) => users.id.eq(1))
  .label("users.byId")

await byId.many()
// with sqlComments: /* label=users.byId */ SELECT "id" FROM "users" WHERE ("id" = $1)
await byId.many({ label: "GET /users:id" })
```

A label is 1 to 128 characters of `A-Z a-z 0-9 space _ . : / -`, else `InvalidArgumentError`. Use fixed names from the code, never request data: with `sqlComments` each label is its own SQL text, with its own prepared statement. `.toSQL()` does not show the comment.

### Logging and sensitive columns

`log: true` prints one line per statement, `log: "errors"` only the failed ones. Parameters print as their types, and a database error as its name or code, because its message can hold values:

```text
SELECT "id" FROM "users" WHERE ("id" = $1) -- $1=<number> (1.42ms)
```

A function gets every event, redacted the same way. A warning for slow queries:

```ts norun
import { sumak } from "sumak"
import { pgDialect } from "sumak/pg"

const db = sumak({
  dialect: pgDialect(),
  driver,
  schema,
  log: (event) => {
    if (event.phase === "end" && event.durationMs > 200) {
      console.warn("slow query", event.durationMs, event.sql, event.params)
    }
  },
})
```

The function runs in the async context of the query, so an `AsyncLocalStorage` with the request id can be read in it.

`debugLogger` and `createOtelListener` take `params`: `"redact"`, `"show"` or `(value, index) => unknown`. A column declared `text().sensitive()` prints `<redacted>` under every setting; with one such column in the schema, so does every value that is not tied to another column, such as those of raw SQL. `.sensitive()` does not hide rows; that is [`dataMasking`](#datamasking).

### OpenTelemetry

`createOtelListener` from `sumak/otel` turns the events into spans:

```ts
import { context, trace } from "@opentelemetry/api"
import { createOtelListener } from "sumak/otel"

const onQuery = createOtelListener({
  tracer: trace.getTracer("app"),
  api: { context, trace },
  namespace: "app|public",
  attributes: { "server.address": "db.internal" },
})
```

A statement is a CLIENT span named like `SELECT users`, with the attributes of the OpenTelemetry database conventions. A transaction is an INTERNAL span; with `api` its statements are its children. `includeSql: true` adds the SQL text and `params` the parameters.

### Limits

A statement that binds more values than the database accepts throws `ParameterLimitError` when it is compiled, before anything is sent: `INSERT INTO "users" binds 70000 parameters; pg allows 65535. Split the rows into several inserts`. The limits are 65535 on PostgreSQL, MySQL and MariaDB, 32766 on SQLite and 2098 on SQL Server, which also accepts at most 1000 rows in one `INSERT ... VALUES` (`kind: "rows"`). `LIMIT` and `OFFSET` are parameters and count. `sumak({ maxParameters })` sets another limit, for a pooler that allows less or a server that allows more. `db.compile()`, `.toSQL()`, `.toCompiled()` and `db.prepared()` all check once, when the statement is compiled; a compiled query is not checked again on each call.

A name longer than the database allows throws `IdentifierTooLongError` when the SQL is printed: 63 bytes on PostgreSQL (a longer name would be cut silently), 64 characters on MySQL and MariaDB, 128 on SQL Server; aliases may be 63 bytes, 255 characters and 128 characters. SQLite has no limit. The error has the `unit` it counted in. Names that sumak generates for column constraints stay within 63 bytes: a longer one becomes a 54-byte prefix, `_` and 8 hex digits, the same on every run.

### Error model

Every error sumak creates is a `SumakError` with a stable `code`; switch on the code or the class, not on the message. `SumakErrorCode` is the union of the codes, and a code never changes within a major version. `SecurityError` and `UnexpectedRowCountError` are abstract parents with no code of their own. An error thrown by code you supplied (a hook, a plugin option, the `error` callback of `.one()`) passes through unchanged.

```ts
import { SumakError } from "sumak"

async function onlyUser() {
  try {
    return await db.selectFrom("users").select("id").one()
  } catch (error) {
    if (error instanceof SumakError && error.code === "SUMAK_ROW_NOT_FOUND") return null
    throw error
  }
}
```

The classes, one row per code, generated by `scripts/error-table.ts`:

<!-- error-table:start -->

| Code                              | Class                            | Entry           | Thrown when                                                                                                                     |
| --------------------------------- | -------------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `SUMAK_ARG_INVALID`               | `InvalidArgumentError`           | `sumak`         | A call got a value of the wrong type or shape.                                                                                  |
| `SUMAK_AST_INVALID`               | `InvalidNodeError`               | `sumak`         | A hand-built or plugin-built AST cannot be printed.                                                                             |
| `SUMAK_AST_UNREACHABLE`           | `UnreachableNodeError`           | `sumak`         | `assertNever()` reached a node type no switch handles.                                                                          |
| `SUMAK_CASL_FORBIDDEN`            | `ForbiddenByCaslError`           | `sumak`         | No CASL rule allows the action.                                                                                                 |
| `SUMAK_CASL_NO_AST`               | `MissingCaslAstError`            | `sumak`         | A CASL rule has conditions but no `ast`.                                                                                        |
| `SUMAK_CASL_UNSUPPORTED_OPERATOR` | `UnsupportedCaslOperatorError`   | `sumak`         | A CASL rule uses an operator sumak cannot translate.                                                                            |
| `SUMAK_CLI_CONFIG`                | `CliError`                       | `sumak/cli`     | The config file cannot be loaded or lacks a required part.                                                                      |
| `SUMAK_CLI_REFUSED`               | `CliError`                       | `sumak/cli`     | The command would drop live objects and `--allow-destructive` is not set.                                                       |
| `SUMAK_CLI_USAGE`                 | `CliError`                       | `sumak/cli`     | The command line is wrong: an unknown command or flag, a flag without its value.                                                |
| `SUMAK_CONFIG_INVALID`            | `InvalidConfigError`             | `sumak`         | `sumak()`, a plugin, `db.use()` or a migration option is wrong.                                                                 |
| `SUMAK_CONNECTION_CLOSED`         | `ConnectionClosedError`          | `sumak`         | A pinned instance is used after its `db.connection()` callback settled, or any instance after `db.close()`.                     |
| `SUMAK_CONNECTION_UNSUPPORTED`    | `ConnectionNotSupportedError`    | `sumak`         | `db.connection()` or a migration lock on a driver that cannot pin a connection.                                                 |
| `SUMAK_CONTEXT_MISSING`           | `MissingContextError`            | `sumak`         | A plugin needs request context that is not there.                                                                               |
| `SUMAK_CURSOR_INVALID`            | `InvalidCursorError`             | `sumak`         | `.page()` got a cursor that is damaged, of another ordering, or signed with another secret.                                     |
| `SUMAK_DB_CANCELLED`              | `DbError`                        | `sumak`         | The statement was cancelled on the server by someone else.                                                                      |
| `SUMAK_DB_CHECK`                  | `DbError`                        | `sumak`         | A CHECK or exclusion constraint refused a row.                                                                                  |
| `SUMAK_DB_CONNECTION`             | `DbError`                        | `sumak`         | The connection could not be made or was lost.                                                                                   |
| `SUMAK_DB_DEADLOCK`               | `DbError`                        | `sumak`         | The database ended the transaction to break a deadlock; run it again.                                                           |
| `SUMAK_DB_FOREIGN_KEY`            | `DbError`                        | `sumak`         | A foreign key refused a row, or the removal of a row another one points to.                                                     |
| `SUMAK_DB_NOT_NULL`               | `DbError`                        | `sumak`         | A NOT NULL column got no value.                                                                                                 |
| `SUMAK_DB_SERIALIZATION`          | `DbError`                        | `sumak`         | The transaction conflicts with a concurrent one; run it again.                                                                  |
| `SUMAK_DB_TIMEOUT`                | `DbError`                        | `sumak`         | The database gave up waiting: a lock wait or its own statement timeout.                                                         |
| `SUMAK_DB_UNIQUE`                 | `DbError`                        | `sumak`         | A unique constraint or primary key refused a row.                                                                               |
| `SUMAK_DB_UNKNOWN`                | `DbError`                        | `sumak`         | Any other database error; `nativeCode` and `cause` say which.                                                                   |
| `SUMAK_DDL_INVALID`               | `InvalidDdlError`                | `sumak`         | A DDL builder or node is incomplete or contradictory.                                                                           |
| `SUMAK_DIALECT_IDENTIFIER_LENGTH` | `IdentifierTooLongError`         | `sumak`         | A table, column or alias is longer than the database allows: 63 bytes on PostgreSQL, 64 characters on MySQL, 128 on SQL Server. |
| `SUMAK_DIALECT_PARAM_LIMIT`       | `ParameterLimitError`            | `sumak`         | A statement binds more values than the database accepts, or an `INSERT … VALUES` has more rows than SQL Server's 1000.          |
| `SUMAK_DIALECT_UNSUPPORTED`       | `UnsupportedDialectFeatureError` | `sumak`         | The dialect cannot express the statement or option.                                                                             |
| `SUMAK_DRIVER_MISSING`            | `MissingDriverError`             | `sumak`         | A method that runs a statement is called on an instance built without `driver`.                                                 |
| `SUMAK_DRIVER_UNSUPPORTED`        | `UnsupportedDriverFeatureError`  | `sumak`         | The driver cannot do what was asked: a transaction, a savepoint, an isolation level, a stream or a statement timeout.           |
| `SUMAK_EXPR_INVALID`              | `InvalidExpressionError`         | `sumak`         | An expression or function call is malformed.                                                                                    |
| `SUMAK_INTERNAL_BUG`              | `InternalError`                  | `sumak`         | An invariant of sumak itself failed; a sumak bug, never caused by user input.                                                   |
| `SUMAK_MIGRATE_CHECKSUM`          | `MigrationChecksumError`         | `sumak/migrate` | A migration file was edited after it was applied, or differs from `sumak.sum`.                                                  |
| `SUMAK_MIGRATE_DESTRUCTIVE`       | `DestructiveMigrationError`      | `sumak/migrate` | The diff drops data and `allowDestructive` is not set.                                                                          |
| `SUMAK_MIGRATE_DRIVER_REQUIRED`   | `MigrationRequiresDriverError`   | `sumak/migrate` | `applyMigration`, `runPlan` or `readLiveSchema` without a driver.                                                               |
| `SUMAK_MIGRATE_ENUM`              | `EnumMigrationError`             | `sumak/migrate` | An enum change cannot be planned.                                                                                               |
| `SUMAK_MIGRATE_FILE`              | `MigrationFileError`             | `sumak/migrate` | A migration file, `sumak.sum` or a snapshot has a name, header, dialect or version that cannot be used.                         |
| `SUMAK_MIGRATE_HISTORY`           | `MigrationHistoryError`          | `sumak/migrate` | The files and the history do not fit: a file is missing, older than an applied one or half applied, or two follow the same one. |
| `SUMAK_MIGRATE_LOCK_TIMEOUT`      | `MigrationLockTimeoutError`      | `sumak/migrate` | Another migration holds the migration lock; nothing was applied.                                                                |
| `SUMAK_MIGRATE_PLAN_INVALID`      | `InvalidMigrationPlanError`      | `sumak/migrate` | A plan cannot be built from the two schemas.                                                                                    |
| `SUMAK_MIGRATE_RENAME`            | `MigrationRenameError`           | `sumak/migrate` | A `renames` entry names nothing.                                                                                                |
| `SUMAK_MIGRATE_STEP_FAILED`       | `MigrationStepError`             | `sumak/migrate` | A migration statement failed.                                                                                                   |
| `SUMAK_MIGRATE_WOULD_FAIL`        | `MigrationWouldFailError`        | `sumak/migrate` | A NULL in a column that becomes NOT NULL, or duplicates under a new unique key; nothing was applied.                            |
| `SUMAK_PARAM_TYPE`                | `InvalidParameterError`          | `sumak`         | A bound value is not one sumak binds.                                                                                           |
| `SUMAK_QUERY_ALL_ROWS`            | `AllRowsError`                   | `sumak`         | An UPDATE or DELETE has no filter of its own and no `.allRows()`.                                                               |
| `SUMAK_QUERY_CONFLICT`            | `ConflictingClausesError`        | `sumak`         | Two parts of one statement exclude each other or repeat a name.                                                                 |
| `SUMAK_QUERY_EMPTY`               | `EmptyQueryError`                | `sumak`         | A builder lacks something the statement needs: no column, no row, no WHEN branch.                                               |
| `SUMAK_QUERY_GENERATED_COLUMN`    | `GeneratedColumnError`           | `sumak`         | `values()`, `set()` or an upsert writes a `generatedAlwaysAs` column.                                                           |
| `SUMAK_QUERY_INVALID`             | `InvalidQueryError`              | `sumak`         | The parts of a statement are valid and the statement is not.                                                                    |
| `SUMAK_QUERY_NO_RETURNING`        | `NoReturningError`               | `sumak`         | `.many()`, `.one()` or `.first()` on a write without `returning()`.                                                             |
| `SUMAK_QUERY_UNKNOWN_ALIAS`       | `UnknownAliasError`              | `sumak`         | A callback or `selectAll()` names an alias that is not in scope.                                                                |
| `SUMAK_QUERY_UNKNOWN_COLUMN`      | `UnknownColumnError`             | `sumak`         | A query reads or writes a column the table or source does not have.                                                             |
| `SUMAK_RESULT_DECODE`             | `ResultDecodeError`              | `sumak`         | A value a driver returned cannot become the type its column declares.                                                           |
| `SUMAK_RESULT_INVALID`            | `ResultValidationError`          | `sumak`         | A row does not match the schema of `.validateWith()`.                                                                           |
| `SUMAK_RESULT_NOT_SCOPED`         | `RawResultNotScopedError`        | `sumak`         | `dataMasking` got the rows of a raw statement with none of its columns among them.                                              |
| `SUMAK_ROW_CROSS_TENANT_JOIN`     | `CrossTenantJoinError`           | `sumak`         | `multiTenant({ strict: true })` sees a listed and an unlisted table in one SELECT.                                              |
| `SUMAK_ROW_NOT_FOUND`             | `NotFoundError`                  | `sumak`         | `.one()` got no row.                                                                                                            |
| `SUMAK_ROW_SCOPE`                 | `RowScopeError`                  | `sumak`         | A row-scope plugin cannot filter a listed table in some position.                                                               |
| `SUMAK_ROW_TOO_MANY`              | `TooManyRowsError`               | `sumak`         | `.one()` got more than one row.                                                                                                 |
| `SUMAK_RUN_ABORTED`               | `AbortError`                     | `sumak`         | The caller's `AbortSignal` fired; `name` stays `"AbortError"`.                                                                  |
| `SUMAK_RUN_TIMEOUT`               | `QueryTimeoutError`              | `sumak`         | A statement or a transaction outlived its `timeoutMs`.                                                                          |
| `SUMAK_SCHEMA_INVALID`            | `InvalidSchemaError`             | `sumak`         | `defineSchema()` or a chained call got a contradiction.                                                                         |
| `SUMAK_SECURITY_UNSAFE_INPUT`     | `UnsafeInputError`               | `sumak`         | An identifier, function name, operator, type name or literal that sumak will not print.                                         |
| `SUMAK_TX_CLOSE`                  | `TransactionCloseError`          | `sumak`         | `close()` is called on the instance of a transaction or of `db.connection()`.                                                   |
| `SUMAK_TX_CLOSED`                 | `TransactionClosedError`         | `sumak`         | A transaction-scoped instance is used after its transaction ended.                                                              |
| `SUMAK_TX_NESTED_OPTIONS`         | `NestedTransactionOptionsError`  | `sumak`         | A nested `transaction()` got options.                                                                                           |
| `SUMAK_TX_ROLLED_BACK`            | `TransactionRolledBackError`     | `sumak`         | PostgreSQL answered COMMIT with ROLLBACK. Also the `error` of the event after `trx.rollback()`.                                 |
| `SUMAK_TX_UNSUPPORTED`            | `TransactionNotSupportedError`   | `sumak`         | `db.transaction()` on a pooled driver without `transaction()`.                                                                  |
| `SUMAK_VALIDATION_FAILED`         | `ValidationError`                | `sumak`         | A `validators()` predicate rejected a value at compile time.                                                                    |

<!-- error-table:end -->

Notes on the classes:

- `MissingDriverError` — a builder was asked to execute but no driver is configured.
- `NotFoundError` and `TooManyRowsError`, both `UnexpectedRowCountError` — `.one()` saw 0 or more than 1 rows. `.one({ error: ({ rowCount, sql }) => new HttpError(404) })` throws your own error instead.
- `UnsupportedDialectFeatureError` — the query uses something the dialect lacks, or a transaction option the dialect cannot honour.
- `UnsupportedDriverFeatureError` — the [driver](#drivers) cannot do what was asked. Fields: `driver`, `feature`.
- `DbError` — the database or the connection failed. See [Database errors](#database-errors).
- `QueryTimeoutError` — a `timeoutMs` passed. Fields: `timeoutMs`, `scope`, `label`.
- `TransactionClosedError` / `ConnectionClosedError` — a handle from `db.transaction()` or `db.connection()` was used after its block ended, or any instance after `db.close()`.
- `MigrationStepError`, `MigrationRenameError`, `DestructiveMigrationError`, `MigrationRequiresDriverError` — from `sumak/migrate`. See [Migrations](#migrations).
- `SecurityError` — base class of the errors below.
- `RowScopeError` — `multiTenant` or `caslAuthz` could not scope a listed table, the tenant id is missing, or a statement writes another tenant's id. Fields: `plugin`, `table`, `reason`. See [`multiTenant`](#multitenant).
- `CrossTenantJoinError` — `multiTenant({ strict: true })` saw a listed and an unlisted table in one SELECT.
- `ForbiddenByCaslError` — no CASL rule allows the action. See [`caslAuthz`](#caslauthz-casl-rules--ast-where-injection).

### Database errors

An error of the database or the connection is a `DbError` on every driver. Switch on `kind`, which is the same for all databases:

```ts norun
import { DbError } from "sumak"

try {
  await db.insertInto("users").values({ name: "Ada", email: "ada@example.com" }).exec()
} catch (error) {
  if (!(error instanceof DbError) || error.kind !== "unique") throw error
  console.log(error.message) // unique constraint violated (constraint "users_email_key", table "users", code 23505)
  console.log(error.constraint) // users_email_key
}
```

| `kind`                                     | When                                                           |
| ------------------------------------------ | -------------------------------------------------------------- |
| `unique`, `foreignKey`, `notNull`, `check` | a constraint refused the row                                   |
| `deadlock`, `serialization`                | the transaction has to run again (see [Retry](#retry))         |
| `timeout`                                  | the database gave up: a lock wait or its own statement timeout |
| `cancelled`                                | someone else cancelled the statement on the server             |
| `connection`                               | the connection could not be made or was lost                   |
| `unknown`                                  | anything else; `nativeCode` and `cause` say what               |

- Other fields: `code` (`SUMAK_DB_UNIQUE`, …), `nativeCode` (a SQLSTATE or the database's own number), `dialect`, `sql`, `constraint`, `table`, `columns` (keys of the schema). A name is there only when the client gives it.
- `cause` is the client's own error. It can quote a value of a row; the message of a `DbError` never does.

The `errors` option of `sumak()`:

| Key                | Default | What it does                                                             |
| ------------------ | ------- | ------------------------------------------------------------------------ |
| `params`           | `false` | `true` adds the bound values as `error.params`                           |
| `wrapDriverErrors` | `true`  | `false` rejects with the client's error instead of a `DbError`           |
| `callSite`         | `true`  | Adds the stack of the code that ran the statement; `false` leaves it out |

---

## Testing

> [!NOTE]
> `sumak/testing` is experimental: it can change in any version.

`testDb()` gives a `sumak()` instance on a new database with everything the schema declares. Pass it an empty `PGlite`, or a `better-sqlite3` database for SQLite. `testTransaction()` puts one transaction around a test and rolls it back, so tests share a database and none sees the rows of another:

```ts norun
import assert from "node:assert/strict"
import test from "node:test"

import { PGlite } from "@electric-sql/pglite"
import type { Sumak } from "sumak"
import { testDb, testTransaction } from "sumak/testing"

async function signUp(db: Sumak<typeof schema, "pg">, email: string) {
  await db.transaction(async (trx) => {
    await trx.insertInto("users").values({ name: "Ada", email }).exec()
  })
}

const app = await testDb(schema, new PGlite())
test.after(() => app.close())

test("signUp() stores the user", async () => {
  await using t = await testTransaction(app)
  await signUp(t.db, "ada@example.com")
  const users = await t.db.selectFrom("users").select("email").many()
  assert.deepEqual(users, [{ email: "ada@example.com" }])
})
```

- Give `t.db` to the code under test. A call on `app` itself waits until the test is over, because PGlite and SQLite are one connection; a test that awaits one hangs.
- `t.db.transaction()` is a savepoint. Nothing is committed, so `afterCommit()` callbacks do not run.
- The instance has no plugins: `app.use(...plugins)` returns one with those of your application.
- `testTransaction()` takes any instance whose driver has `db.transaction()`.

### Checking a driver

`driverContract()` returns the checks that every driver of sumak passes, for any test runner. `capabilities` is what you expect the driver to declare; a call they rule out must be refused:

```ts norun
import { DatabaseSync } from "node:sqlite"
import test from "node:test"

import { nodeSqliteDriver } from "sumak/drivers/node-sqlite"
import { sqliteDialect } from "sumak/sqlite"
import { driverContract } from "sumak/testing"

const cases = driverContract({
  dialect: sqliteDialect(),
  capabilities: {
    dialect: "sqlite",
    transactions: "interactive",
    savepoints: true,
    isolation: [],
    stream: "interleaved",
    cancel: "none",
    namedStatements: false,
    settings: false,
    copy: false,
  },
  make: async () => {
    const file = new DatabaseSync(":memory:")
    return { driver: nodeSqliteDriver(file), dispose: async () => file.close() }
  },
})
for (const { name, run } of cases) test(name, run)
```

Run the cases one after the other: each creates tables named `sumak_conf_*` and drops them. `make()` is called once for each case.

---

## Migrations

sumak ships a structural schema-diff engine: give it two schemas and it returns the DDL steps to go from one to the other. The migration functions are in `sumak/migrate`. The [`sumak` command](#cli) works on top of them: it writes the steps to [migration files](#migration-files) and applies those, or changes a database directly.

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

### Plan and apply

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

### Locks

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

### Column defaults

A default that is added or changed on an existing column becomes a `SET DEFAULT` step. A removed default becomes `DROP DEFAULT`. Literal defaults and `defaultTo(sql`…`)` expressions are compared by value, so an unchanged default emits nothing.

### Destructive-change guard

Drops are opt-in: the diff throws `DestructiveMigrationError` unless you ask for them. A changed named constraint (a CHECK or foreign key is dropped and added again) and a narrowed column type are destructive too. `isDestructive(node)` is the one definition the diff, the runner and the CLI share.

```ts
import { diffSchemas } from "sumak/migrate"

diffSchemas(after, before, { allowDestructive: true }) // OK, emits the DROPs
diffSchemas(after, before, { allowDestructive: "ignore" }) // skips DROPs, keeps adds
```

Dropping a constraint that has no `name` in the "before" schema throws, because `DROP CONSTRAINT` needs a name. Give the constraint a `name`, or pass `allowDestructive: "ignore"` to skip that drop.

### Renames and backfill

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

### Rows that forbid a step

Before the first statement, `applyMigration()` and `runPlan()` count the rows a step would fail on: a NULL under a new NOT NULL, and duplicates under a new unique key. If there are any, they throw `MigrationWouldFailError` (`reason`, `table`, `columns`, `count`) and change nothing:

```text
cannot make users.email NOT NULL: 2 rows have a NULL in it. Nothing was changed; fill them first.
cannot add a unique key on users.email: 1 value occurs in more than one row. Nothing was changed; remove the duplicates first.
```

A unique index on an expression is not counted when the same plan changes the columns of its table.

### Steps that block or lose data: `lintPlan()`

`lintPlan()` lists the steps of a plan that make other sessions wait, can fail on the rows that exist, or can lose data. It reads the plan, not the database, and a table the plan creates has no findings.

```ts
import { lintPlan, planMigration } from "sumak/migrate"

const plan = planMigration(db, before, after)
for (const f of lintPlan(plan, { dialect: db.dialect })) {
  console.warn(`${f.code}: ${f.message}. Safer: ${f.safe}`)
}
```

A finding has `code`, `severity`, `step` (the position in `plan.steps`), `table`, `column`, `message` and `safe`.

| `code`                 | What the step does                                                | Database   |
| ---------------------- | ----------------------------------------------------------------- | ---------- |
| `set-not-null`         | makes a column NOT NULL and reads every row under a lock          | all        |
| `narrow-type`          | changes a column to a type that holds less                        | all        |
| `table-rewrite`        | writes every row again                                            | all        |
| `index-not-concurrent` | builds an index while writes wait                                 | PostgreSQL |
| `fk-not-valid`         | adds a foreign key and checks every row under a lock              | PostgreSQL |
| `check-not-valid`      | adds a CHECK and checks every row under a lock                    | PostgreSQL |
| `add-unique`           | adds a unique key, which fails on duplicates                      | all        |
| `rename-candidate`     | drops one column and adds another: a rename would keep the values | all        |
| `drop-index`           | drops an index queries may use; its `severity` is `"info"`        | all        |

### Constraints without a long lock: `safe`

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

### Concurrent indexes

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
- A build that fails leaves an INVALID index behind. A plan from [`readLiveSchema()`](#reading-the-live-schema-from-code) drops it and builds it again.

### Comparing with a stored schema

`serializeSchema()` turns a schema into JSON, and `diffSchemas()`, `planMigration()` and `applyMigration()` take that JSON as the "before" side.

```ts
import { diffSchemas, serializeSchema } from "sumak/migrate"
import { pgDialect } from "sumak/pg"

const stored = JSON.stringify(serializeSchema(before, pgDialect()))

diffSchemas(JSON.parse(stored), after, { dialect: pgDialect() })
```

### SQLite table rebuilds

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
- Plan from [`readLiveSchema()`](#reading-the-live-schema-from-code): it carries triggers and AUTOINCREMENT over. A run that would lose a column, an index, a trigger, AUTOINCREMENT or a DEFERRABLE, ON CONFLICT or COLLATE clause stops and rolls back.
- A run that would lose a foreign key neither schema has throws `InvalidMigrationPlanError` with the name of the key and rolls back. Plan from `readLiveSchema()`, or declare the key in both schemas. In a migration file a [header](#headers-of-a-file) lets the key go.
- `foreign_keys` is off during the run, so the rows of cascading children stay, and `PRAGMA foreign_key_check` has to come back empty before the commit. The run therefore needs its own transaction: it cannot be inside `db.transaction()` while foreign keys are on, nor use `transaction: false`.
- It is destructive only when a column is dropped or a type narrows.

### Ordering

Drops, then new tables (sorted by foreign-key dependency), then `ADD COLUMN` / `ALTER COLUMN` on the tables that stay. A table is dropped after the foreign keys that depend on it. `COMMENT` steps are planned only where the dialect stores comments.

### Namespaces and sequences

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

### Roles and grants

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

### Tables in another database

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

### Foreign keys, MySQL types and existing databases

A column-level `.references()` creates a real, named foreign key on every dialect, MySQL included (<table>_<column>_fkey). A `serial()` column on MySQL is `int AUTO_INCREMENT` (`bigserial()`: `bigint AUTO_INCREMENT`), so the referencing column is a plain `integer()` / `bigint()`. When the diff meets a database built with the old types or without the keys, it plans a column type change and an `ADD CONSTRAINT`. A type change under a foreign key drops the key, changes both columns and adds the key again; it throws and names the key when only one side changes. MySQL commits every statement, so after a failure in between the key is missing until the migration runs again. [MIGRATION.md](./MIGRATION.md#ddl-and-migrations) lists the steps.

---

## Schema as code

`defineSchema` holds everything the database has, not only tables, so one value describes it and the migration diff compares two of them ([#91](https://github.com/productdevbook/sumak/issues/91)). The objects are typed calls chained on the schema, so a view's rows and a function's arguments are known to `sumak`:

<!-- docs:prelude catalog -->

```ts
import { expr, defineSchema, integer, namedEnum, serial, sql, text } from "sumak"
import { arg, createFunction } from "sumak/ddl"

const role = namedEnum("user_role", ["admin", "member"])

const catalog = defineSchema({
  enums: [role],
  tables: {
    members: { id: serial().primaryKey(), name: text().notNull(), role: role.column().notNull() },
    orders: {
      id: serial().primaryKey(),
      owner: text().notNull(),
      price: integer().notNull(),
    },
  },
})
  .functions(() => ({
    withTax: createFunction("with_tax")
      .args({ net: arg("integer") })
      .returns("integer")
      .languageSql()
      .body(({ net }) => expr(net).mul(sql<number>`2`))
      .build(),
    guard: createFunction("guard_price")
      .returns("trigger")
      .languagePlpgsql()
      .rawBody(
        "BEGIN IF NEW.price <= 0 THEN RAISE EXCEPTION 'price must be positive'; END IF; RETURN NEW; END",
      )
      .build(),
  }))
  .views(({ db }) => ({
    admins: db
      .selectFrom("members")
      .where(({ members }) => members.role.eq("admin"))
      .select("id", "name"),
  }))
  .rls({ orders: "enable" })
  .triggers(({ createTrigger }) => [
    createTrigger("orders_guard")
      .on("orders")
      .before("INSERT")
      .forEachRow()
      .executeFunction("guard")
      .build(),
  ])
  .policies(({ createPolicy }) => [
    createPolicy("orders_owner")
      .on("orders")
      .for("SELECT")
      .using(sql`owner = current_setting('app.user')`)
      .build(),
  ])
```

Build the instance from it. Views are read like tables and functions are `db.fn.<key>(args)`, typed by their arguments and return type:

```ts
import { sumak } from "sumak"
import { pgDialect } from "sumak/pg"

const shop = sumak({ dialect: pgDialect(), schema: catalog })

shop.selectFrom("admins").select("id", "name").toSQL()
// SELECT "id", "name" FROM "admins"

shop
  .selectFrom("orders")
  .select(({ orders }) => ({ gross: shop.fn.withTax({ net: orders.price }) }))
  .toSQL()
// SELECT with_tax("price") AS "gross" FROM "orders"
```

From nothing to the schema, and later changes, are the same call:

<!-- docs:setup
import { sumak } from "sumak"
import { pgDialect } from "sumak/pg"

const shopLive = sumak({ dialect: pgDialect(), schema: catalog, driver })
-->

```ts norun
import { applyMigration } from "sumak/migrate"

await applyMigration(shopLive, {}, catalog) // create everything
```

### Keys

| Call or key                                              | Value                                                       |
| -------------------------------------------------------- | ----------------------------------------------------------- |
| `tables`                                                 | Required. The columns of every table.                       |
| `enums`                                                  | `namedEnum(...)[]`, or `{ name: ["a", "b"] }`.              |
| `.views(({ db, materialized, fromSql }) => ({ … }))`     | Each view is a query on the tables and the views before it. |
| `.functions(() => ({ key: createFunction(…).build() }))` | Called as `db.fn.key(args)`.                                |
| `.triggers(({ createTrigger }) => [ … ])`                | `.executeFunction(key)` takes a function key defined above. |
| `.rls({ table: "enable" \| "force" })`                   | Row-level security mode per table.                          |
| `.policies(({ createPolicy }) => [ … ])`                 | `createPolicy(name).on(table)…build()`.                     |

`namedEnum(name, values).column()` is typed as the union of its values on select and insert. The name is an identifier or `schema.identifier`. A column from an enum that `enums` does not list throws.

`defineSchema` throws for: an enum listed twice or with duplicate values; a view with the name of a table; a duplicate function (same schema, name and input argument types; overloads differ), trigger (table and name) or policy (table and name); an `rls` table not in `tables`; a policy on a table without an `rls` entry (it would have no effect). A view's query cannot hold a bound value: use literals through `sql`.

### What a diff does

- **Enums.** New values become `ALTER TYPE … ADD VALUE`, in position. Removing or reordering a value throws `EnumMigrationError`, unless `enumRebuild: true` is given with `allowDestructive: true`: then the type is created anew and every column is cast to it. A row that holds a removed value, or a view or policy on the column, fails the plan, and everything rolls back. A removed enum is dropped, and refused while a column of the target schema still uses it.
- **Views.** A changed view is `DROP` + `CREATE`, with the views that read it rebuilt too.
- **Functions.** A body, volatility, language, `strict`, security or parallel change is `CREATE OR REPLACE`. A changed return type, or argument name, mode or default, is `DROP` + `CREATE`; a removal is `DROP`. Everything that calls a dropped function (views, functions, policies) is dropped and recreated with it, and so are the triggers that execute it. Removing a function the target schema still calls throws.
- **Triggers.** A changed trigger is `DROP` + `CREATE`.
- **RLS.** `enable`, `force`, back to `enable` (`NO FORCE`), or removed (`DISABLE`, after `NO FORCE` when it was forced).
- **Policies.** A changed role list, `USING` or `WITH CHECK` is `ALTER POLICY`. A changed command, permissive or restrictive kind, or a removed role list, `USING` or `WITH CHECK` is `DROP` + `CREATE`.

Order, so one transaction works. Drops: policies, RLS, triggers, views, functions, then tables and columns. Creates: enums, tables, functions, views, triggers, RLS, policies. Functions and views are each ordered by what they call or read.

### Raw SQL entries

Definitions read from a catalog are text, not builder calls. The typed form has a place for that text:

```ts
import { defineSchema, serial, text } from "sumak"
import { sql } from "sumak"
import { createFunction } from "sumak/ddl"

const imported = defineSchema({
  tables: { members: { id: serial().primaryKey(), name: text().notNull() } },
})
  .functions(() => ({
    one: createFunction("one").returns("integer").languageSql().rawBody("SELECT 1").build(),
  }))
  .views((view) => ({
    memberNames: view.fromSql<{ id: number; name: string }>(sql`SELECT id, name FROM members`),
  }))
```

`fromSql` prints the query as written, and `rawBody(text)` prints the body verbatim between dollar quotes (the tag is chosen so the body cannot close it); set the language first. Their types are the ones you give. For new code use a typed view query, `.body()` or `.plpgsql()`. A dependency that exists only inside raw text is not ordered by the diff.

### What `allowDestructive` gates

Only data loss: `DROP TABLE`, `DROP COLUMN` and `DROP TYPE` throw `DestructiveMigrationError` unless `allowDestructive` is set, and are the steps `plan.hasDestructiveSteps` counts. Removing a view, function, trigger, policy or RLS entry is not gated. `allowDestructive: "ignore"` keeps all removed objects; changed ones are still rebuilt.

Limits: function calls are matched by name, so overloads and schema-qualified calls are not told apart; a function body that reads a view created in the same plan is created too early.

### Other dialects

Enums, functions, triggers, RLS and policies are PostgreSQL only. On MySQL, SQL Server and SQLite a schema that uses them throws `UnsupportedDialectFeatureError` when the plan compiles. Tables and views work everywhere.

---

## Introspection

Read a live database's schema and generate matching sumak TypeScript code. The functions are in `sumak/introspect`.

```ts norun
import { writeFileSync } from "node:fs"

import { generateSchemaCode, introspect } from "sumak/introspect"

const found = await introspect(live.driver(), "pg") // IntrospectedSchema

// Emit a file you can commit next to your app:
writeFileSync("schema.ts", generateSchemaCode(found))
```

Per-dialect entry points: `introspectPg`, `introspectMysql`, `introspectSqlite`, `introspectMssql`. They all normalize to the same `IntrospectedSchema` shape, so the generator and the migration diff do not care which engine produced it.

### What's recovered

- Table and column names.
- Data types with their length and precision, mapped back to sumak column factories.
- Generated columns, constraint names and PostgreSQL column comments.
- `notNull` / nullable, single- and multi-column `primaryKey`, `unique`, foreign keys (including composite) with `ON DELETE` / `ON UPDATE` actions.
- CHECK constraint bodies, from `pg_get_constraintdef` on PostgreSQL, `information_schema.check_constraints` on MySQL 8.0.16 and later, `sys.check_constraints` on SQL Server and `sqlite_master.sql` on SQLite.
- Named indexes: non-PK, non-UNIQUE indexes round-trip with their column order, `UNIQUE` flag, `USING` method (PostgreSQL, MySQL) and partial `WHERE` predicate. On PostgreSQL an index column that is an expression or has an option comes back as an object (`column` or `expression`, `direction`, `nulls`, `opclass`, `collate`), with `include` and `with`. An index it cannot read with certainty comes back as one `expression` entry and a line in `IntrospectedSchema.warnings`.
- `SERIAL` / `AUTOINCREMENT` detection: a `nextval(…)` default on PostgreSQL, `auto_increment` on MySQL, `is_identity` on SQL Server, pragma info on SQLite.
- Identity columns: PostgreSQL `GENERATED ALWAYS` or `BY DEFAULT AS IDENTITY` is written as `generatedAlwaysAsIdentity()` or `generatedByDefaultAsIdentity()`. A SQL Server `IDENTITY` with a seed or increment other than 1, or on `smallint`, is `generatedAlwaysAsIdentity({ startWith, incrementBy })`; `IDENTITY(1,1)` on `int` and `bigint` stays `serial()`.
- PostgreSQL arrays as `.array(n)`, and the factories of `sumak/pg` imported from there. A type that no factory prints exactly (PostgreSQL `money` or `time(3)`, MySQL `datetime(3)` or `timestamp`, SQL Server `varchar(n)`) is written as a `customType` declared at the top of the file.
- Column types of MySQL, SQLite and SQL Server: `tinyint`, `mediumint`, `decimal(p, s)`, `nvarchar(n)`, `datetime2`, `money` and `blob` are written with their own factories. MySQL `datetime(6)` is `timestamp()`.
- A MySQL `ENUM`, and on PostgreSQL and SQLite a CHECK named `<table>_<column>_check` that holds a text column to a list of values, is `text().oneOf([...])`.

### Choosing what is read

```ts norun
import { generateSchemaCode, introspect } from "sumak/introspect"

const found = await introspect(live.driver(), "pg", {
  schemas: ["svc_*"], // PostgreSQL: namespaces to read besides public
  exclude: ["other_svc_*", "!other_svc_shared"],
})
const code = generateSchemaCode(found, {
  types: { "users.preferences": "UserPreferences from ./types" },
  onWarning: (message) => console.error(message),
})
```

- `include` and `exclude` are patterns on the names of tables and views (`users`, `billing.invoices`). `*` is any run of characters, a leading `!` takes back an earlier match, and the last match wins. `exclude` applies after `include`.
- A foreign key to an excluded table is left out, with a line in `IntrospectedSchema.warnings`.
- `types` gives a json or jsonb column its TypeScript type: the key is `table.column` in database names, the value `Type from module`.
- `onWarning` is called for everything the output does not declare as the database has it.
- The per-dialect functions take no filters.

### What `generateSchemaCode` emits

- `generateSchemaCode(found, { casing })` takes `"auto"` (the default), `"snake_case"` or `"none"`. With `auto`, a live schema whose columns all fit snake_case is written with `casing: "snake_case"` and camelCase keys; `none` keeps the database names as keys.
- Namespaces: `introspect(driver, "pg", { schema: ["public", "billing"] })` reads several, and the output has `schemas`, the qualified table keys and the sequences no column owns (see [Namespaces and sequences](#namespaces-and-sequences)).
- Roles: `introspect(driver, "pg", { roles: ["app_user"] })` reads those roles and their grants on the introspected tables, and the output has `roles` and `grants` (see [Roles and grants](#roles-and-grants)).
- `DEFAULT` literals (number, string, boolean, `NULL`) become `.defaultTo(<literal>)`. PostgreSQL `'x'::text` casts are accepted.
- The `now()` / `CURRENT_TIMESTAMP` / `CURRENT_DATE` / `CURRENT_TIME` family and `gen_random_uuid()` (PostgreSQL), `getdate()` / `newid()` and friends (SQL Server) become `.defaultTo(sql`…`)`. The output then starts with `import { sql } from "sumak"` next to the schema import.
- `serial` / `bigserial` defaults are implied by the column factory.
- Any other `DEFAULT` expression becomes `.defaultTo(sql`…`)` with the SQL text of the catalog.
- Composite keys, CHECK constraints and constraints with a name of their own go in a `constraints` object, indexes in `indexes`. Check bodies are the raw SQL the catalog reports.
- What the schema cannot declare, such as a MySQL FULLTEXT index, is left out with a `// TODO:` comment.

### Enums, views, functions, triggers, RLS and policies (PostgreSQL)

`introspectPg` also returns `enums`, `views`, `functions`, `triggers`, `rls` and `policies` (objects owned by an extension are skipped, views come in dependency order). When any exist, `generateSchemaCode` emits a `defineSchema({ … })` module with the chained `.functions()`, `.views()`, `.triggers()`, `.rls()` and `.policies()` calls, and enum columns become `<enum>.column()`. Tables-only output stays a plain schema. View queries, function bodies, trigger `WHEN` and policy `USING` / `WITH CHECK` are the SQL text the catalog reports, written with `fromSql`, `.rawBody()` and `sql` templates; plpgsql is not turned back into the typed builder.

Not recovered: materialized views and view options, languages other than `sql` and `plpgsql`, procedures, aggregates, `RETURNS TABLE`, function `SET` / cost / leakproof, trigger enabled state, constraint triggers, enums outside the schema, roles you did not ask for. A policy on a table without RLS is emitted as a TODO comment.

---

## CLI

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

`db` is the `sumak()` instance of the app, or a function (also async) that returns one. The CLI takes its dialect, schema and driver, and closes the driver when the command ends; plugins, hooks and `onQuery` see no statement of the CLI. Node reads the config from 22.18 on without a loader, and a relative import in it needs its extension (`./src/schema.ts`). `namespace` picks the PostgreSQL schema (default `public`); `namespaces` lists more PostgreSQL schemas to read (`migrate` defaults to the `schemas` of the schema definition).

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

`sumak migrate` without a subcommand is an error. `sumak sql` checks, types and builds [SQL files](#below-typescript-71). What you asked for goes to stdout; progress, questions, warnings and errors go to stderr, with the password of a connection string masked.

### Starting a project: `init`

```bash
sumak init --dialect sqlite --driver better-sqlite3
```

| `--dialect` | `--driver`                                                    |
| ----------- | ------------------------------------------------------------- |
| `pg`        | `pg`, `postgres`, `neon-http`, `pglite`, `bun-sql`            |
| `mysql`     | `mysql2`, `bun-sql`                                           |
| `sqlite`    | `better-sqlite3`, `node-sqlite`, `bun-sqlite`, `libsql`, `d1` |
| `mssql`     | `mssql`                                                       |

- On a terminal `init` asks for a flag you leave out; without one it is an error.
- It installs nothing: it prints the install commands, with the versions sumak supports.
- When one of the two files exists nothing is written; `--force` overwrites both.

### When something is wrong: `doctor`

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

### Several databases: `--env`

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

### Drivers without transactions

`d1Driver` and `neonHttpDriver` have no transactions. `migrate generate`, `check`, `hash` and `squash` open no database and work with them.

- **Neon:** `introspect` works too. For the other `migrate` commands set `migrate.driver` to a driver with transactions, such as `pgDriver`.
- **D1:** the binding exists only in a Worker. Apply each file with `wrangler d1 execute <database> --remote --file <file>`.

### Migration files

`generate` compares the schema with the snapshot of the newest file, and writes the difference:

```bash
sumak migrate generate --name add_posts
```

```text
migrations/20261218143000_add_posts.sql
migrations/meta/20261218143000.snapshot.json
migrations/sumak.sum
```

```sql
-- sumak:statement
CREATE TABLE "posts" ("id" integer PRIMARY KEY NOT NULL, "title" text NOT NULL);
```

Commit all three. The 14 digits are the time in UTC and the id of the migration. The snapshot is the schema after the file, and `sumak.sum` has a checksum of each file.

- A file with a statement that drops or narrows needs `--allow-destructive`; without it nothing is written.
- Findings of [`lintPlan()`](#steps-that-block-or-lose-data-lintplan) are printed on stderr. With `--fail-on warning` a warning stops the command before it writes.
- Steps that commit on their own get a file of their own, such as `CREATE INDEX CONCURRENTLY`.
- A name that changed stops the command until you decide: see [Renames](#renames).
- When two branches each add a file, `generate` and `check` say so: `migrations A and B both follow C; delete one and generate it again`.

### Applying the files

`sumak migrate up` checks the files against `sumak.sum`, takes the [migration lock](#locks) and applies what is pending, in the order of the ids:

```text
20261218143000_add_posts.sql
1 applied
```

- A file and its record commit together, so a file that fails leaves nothing. On MySQL, and in a file with `-- sumak:transaction none`, each statement is recorded after it ran. Fix the failed statement, run `sumak migrate hash`, and `up` goes on from there.
- A file that was edited after it was applied is refused. So is one older than the last applied file, unless you pass `--allow-unordered`.
- Without a migration file `up` is an error.

**Statements that lose data.** When a pending file has a `destructive` statement, `up` lists it and asks first. Only `y` or `yes` goes on:

```text
20261218143002_drop_body.sql: ALTER TABLE "posts" DROP COLUMN "body" [destructive]
Apply 1 statement (1 destructive)? [y/N]
```

A CI job has no terminal to ask on. There `up` applies nothing and exits 1, unless you pass `--yes`:

```text
error: 1 destructive statement; pass --yes to apply it without a terminal
```

`sumak migrate status` prints one line per file, and exits 1 when one is failed, modified or missing:

```text
applied 20261218143000_add_posts.sql
pending 20261218143001_add_body.sql
```

The history is the table `sumak_migrations` in the same database:

| Column               | Value                                                        |
| -------------------- | ------------------------------------------------------------ |
| `id`, `name`         | the 14 digits and the file name                              |
| `checksum`           | of the file that was applied                                 |
| `statements_applied` | how many of its statements ran                               |
| `applied_at`         | when it was finished; NULL while a statement is still to run |
| `duration_ms`        | how long it took                                             |

A plan, a comparison and `sumak introspect` leave this table out.

### Headers of a file

You can edit a generated file or write one yourself, named `<14 digits>_<name>.sql`. Run `sumak migrate hash` afterwards; until then `up` stops with `checksum mismatch`.

| Line                                                                  | Meaning                                                                         |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `-- sumak:statement`                                                  | A statement begins. Without these lines the file is split at each `;`.          |
| `-- sumak:statement destructive`                                      | The same, for a statement that drops or narrows.                                |
| `-- sumak:transaction none`                                           | Runs outside a transaction. On SQLite `up` then needs `--no-lock`.              |
| `-- sumak:rebuild`                                                    | Rebuilds a SQLite table, with the rules of [a rebuild](#sqlite-table-rebuilds). |
| `-- sumak:drops foreign key "posts" ("author_id") REFERENCES "users"` | The rebuild may lose this foreign key.                                          |
| `-- sumak:baseline`, `-- sumak:replaces <ids>`                        | Written by `baseline` and `squash`.                                             |

- Use `-- sumak:statement` before a trigger or a routine, because its body holds semicolons.
- `generate` writes `sumak:drops` when the schema removes the key. If a rebuild would lose a key that only the database has, `up` and `verify` fail and print the line to add.
- An unknown `-- sumak:` line is an error.

### Checking files in CI

`sumak migrate check` needs no database. It exits 2 and prints the steps when somebody changed the schema and forgot `generate`:

```sql
-- alter_table
ALTER TABLE "posts" ADD COLUMN "body" text;
```

`sumak migrate check --against live` compares the database with the newest snapshot, and finds what was changed by hand. It exits 1 while a file is still to be applied, and 2 on a difference:

```text
index ix_x exists only in live
column posts.mood is missing in live
```

`sumak migrate verify` runs the pending files on the database in one transaction and rolls it back. It also counts the [rows that forbid a step](#rows-that-forbid-a-step):

```text
error: 20261218143001_title_required.sql: cannot make posts.title NOT NULL: 1 row has a NULL in it. Nothing was changed; fill it first.
```

- It stops at the first file with `-- sumak:transaction none` and names the files it did not run.
- MySQL and MariaDB commit every DDL statement, so there use `sumak migrate verify --shadow`. It applies all files to the empty database of `migrate.shadow` and compares the result with the schema; exit code 2 is a difference. A database that has a table is refused, and sumak drops nothing there afterwards.

### A database that has its tables already

`sumak migrate baseline` starts the history of an existing database. The database must match the schema: otherwise the command prints the plan and writes nothing. It writes a first file and records it without running it:

```text
migrations/20261218143000_baseline.sql
```

Run `baseline` once more against each other environment that has the tables. In an empty one run `up`, which creates them from the same file.

### Squashing old files

`squash` writes one baseline in the place of every file up to an id, and deletes those files. It opens no database.

```bash
sumak migrate squash --through 20261218143001
```

```sql
-- sumak:baseline
-- sumak:replaces 20261218143000 20261218143001
-- sumak:statement
CREATE TABLE "posts" ("id" integer PRIMARY KEY NOT NULL, "title" text NOT NULL, "body" text);
```

- A database that has all the replaced files gets a new history from the next `up`, and nothing runs. One that has only some of them is refused: apply the old files there first.
- A baseline holds what the schema says. A file you wrote or edited by hand stops the command; `--drop-manual` leaves its own statements out.

### Without files: `push` and `plan`

`push` reads the live database, compares it with the schema and applies the difference at once. It suits a prototype or a test database. `plan` prints the same steps and changes nothing:

```bash
sumak migrate plan
sumak migrate push
```

- `plan` prints `-- no changes` when there is nothing to do. Each step begins with its kind, with `[destructive]` when it loses data and `[blocking]` when other sessions wait for it. Warnings, findings, a summary and the rows of each dropped table and column go to stderr.
- `plan` exits 1 when the rows of the database [forbid a step](#rows-that-forbid-a-step), and with `--fail-on warning` also on a warning. With `--check` it exits 2 when there is a step.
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
- a foreign key to an excluded table;
- on SQLite, a live column type that SQLite reads differently from the schema's, and on MySQL a `timestamp` column where the schema wants `datetime(6)`.

Views, policies, checks and defaults are compared as the database prints them. On PostgreSQL the schema is created in a scratch schema inside a transaction that is always rolled back; SQLite and SQL Server do the same with prefixed scratch tables, and MySQL uses temporary tables.

### Renames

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

### Options and flags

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

| Key                                     | What it sets                                                                                         |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `migrations`                            | the directory of the files, default `./migrations`                                                   |
| `environments`                          | the keys `--env <name>` replaces (see [Several databases](#several-databases---env))                 |
| `namespace`                             | the PostgreSQL schema to migrate and read, default `public`; `sumak_migrations` is in it             |
| `namespaces`                            | more PostgreSQL schemas to read; `push` and `plan` default to the `schemas` of the schema definition |
| `migrate.driver`                        | the connection of `migrate`, instead of the driver of `db`                                           |
| `migrate.shadow`                        | the empty database of `verify --shadow`                                                              |
| `migrate.lock`                          | `"advisory"` (default), `false` or a lock of your own                                                |
| `migrate.lockTimeoutMs`                 | how long to wait for the lock, default 30000                                                         |
| `migrate.ddlLockTimeoutMs`              | how long one statement waits for a table lock                                                        |
| `migrate.safe`                          | [constraints without a long lock](#constraints-without-a-long-lock-safe)                             |
| `migrate.concurrentIndexes`             | [concurrent indexes](#concurrent-indexes)                                                            |
| `migrate.enumRebuild`                   | rebuild a PostgreSQL enum that loses or reorders values; also needs `--allow-destructive`            |
| `migrate.renames`                       | columns and tables with a new name (see [Renames](#renames))                                         |
| `migrate.typeMigrations`                | how a column of another type gets its values                                                         |
| `migrate.backfill`                      | the value of the old rows in a new NOT NULL column                                                   |
| `migrate.exclude`                       | live tables and views to leave alone                                                                 |
| `migrate.schemas`                       | patterns for more PostgreSQL schemas to read                                                         |
| `migrate.recreateViews`                 | the default of `--recreate-views`                                                                    |
| `introspect.outFile`                    | where `introspect` writes; without it, stdout                                                        |
| `introspect.casing`, `introspect.roles` | the defaults of `--casing` and `--roles`                                                             |
| `introspect`                            | `include`, `exclude`, `schemas`, `types` (see [Choosing what is read](#choosing-what-is-read))       |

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

`sumak introspect --out src/schema.generated.ts` writes a file, and needs `--force` to overwrite one. With `--check` it writes nothing and exits 2 when the file is missing or differs from the database. It writes a `defineSchema` module on PostgreSQL when the database has enums, views, functions, triggers, RLS or policies (see [Introspection](#introspection)).

### Applying the files from a program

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

The options are `files`, `allowUnordered`, `searchPath`, and `lock`, `lockTimeoutMs` and `ddlLockTimeoutMs` as in [Locks](#locks).

### Reading the live schema from code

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

---

## Benchmarks

`bench/compile.bench.ts` pits sumak's query compiler against **kysely 0.29.5** and **drizzle-orm 1.0.0-rc.4** on 48 shapes. sumak wins 32 of them; it is faster than drizzle on all 48, by 2.2×–14.7×, and trades with kysely — up to 2.5× ahead, up to 1.9× behind on WHERE chains and scalar functions. Full numbers, the list of what it loses and why, and per-compile wall time in [`bench/README.md`](./bench/README.md).

Run locally:

```bash
bunx vitest bench --run bench/compile.bench.ts
```

A regression guard (`PERF_GUARD=1 bunx vitest run bench/regression.test.ts`) holds a loose floor per scenario so accidental 2× slowdowns show up in CI; see [`bench/baseline.json`](./bench/baseline.json).

Prisma is intentionally excluded — it is a code-gen + engine layer, not a pure query builder, so a compile-time comparison would be a category error.

---

## Examples

Runnable recipes in [`examples/`](./examples), each with a README. CI type-checks every one.

| directory                                          | stack                       |
| -------------------------------------------------- | --------------------------- |
| [`express/`](./examples/express)                   | Express 5 + pg              |
| [`fastify/`](./examples/fastify)                   | Fastify 5 + pg              |
| [`hono/`](./examples/hono)                         | Hono 5 + postgres.js        |
| [`aws-lambda/`](./examples/aws-lambda)             | AWS Lambda + pg             |
| [`cloudflare-d1/`](./examples/cloudflare-d1)       | Cloudflare Workers + D1     |
| [`bun-sqlite/`](./examples/bun-sqlite)             | Bun + bun:sqlite            |
| [`deno/`](./examples/deno)                         | Deno + postgres.js          |
| [`sqlite-script/`](./examples/sqlite-script)       | A Node script + node:sqlite |
| [`nextjs/`](./examples/nextjs)                     | Next.js 16 App Router + pg  |
| [`nuxt/`](./examples/nuxt)                         | Nuxt 4 + Nitro + pg         |
| [`nitro/`](./examples/nitro)                       | Nitro 3 standalone + pg     |
| [`casl-integration/`](./examples/casl-integration) | CASL rules as SQL + pg      |

Highlights: per-request tenant scopes via `multiTenant({ strict: true })`, streaming NDJSON responses backed by pg cursors, `AbortSignal` propagation from client disconnects down to driver cancellation, HMR-safe `Pool` reuse via Nitro's `close` hook, and Lambda timeout handling via `getRemainingTimeInMillis()`.

---

## Architecture

sumak uses a 7-layer pipeline. Your code never touches SQL strings — everything flows through an AST.

```
┌─────────────────────────────────────────────────────────────────┐
│  1. SCHEMA                                                      │
│     sumak({ dialect, schema: defineSchema({ tables }) })        │
│     → DB type auto-inferred, zero codegen                       │
├─────────────────────────────────────────────────────────────────┤
│  2. BUILDER                                                     │
│     db.selectFrom("users").select("id").where(...)              │
│     → Immutable, chainable, fully type-checked                  │
├─────────────────────────────────────────────────────────────────┤
│  3. AST                                                         │
│     .build() → SelectNode (frozen, discriminated union)         │
│     → ~40 node types, Object.freeze on all outputs              │
├─────────────────────────────────────────────────────────────────┤
│  4. BEFORE-HOOKS AND REWRITE RULES                              │
│     "select:before" … "query:before", then optimize: { rules }  │
│     → Yours; no rule is built in                                │
├─────────────────────────────────────────────────────────────────┤
│  5. PLUGINS                                                     │
│     Plugin.transformNode(), in the order listed                 │
│     → Multi-tenancy, soft delete, authorization, audit          │
├─────────────────────────────────────────────────────────────────┤
│  6. NORMALIZE (NbE) AND CHECK                                   │
│     Flatten AND/OR, drop TRUE conjuncts, fold int32 arithmetic  │
│     → Then UPDATE and DELETE must have a WHERE or .allRows()   │
├─────────────────────────────────────────────────────────────────┤
│  7. PRINTER                                                     │
│     .toSQL() → { sql: "SELECT ...", params: [...] }             │
│     → Dialect-specific: PG ($1), MySQL (?), SQL Server (@p0)    │
│     → Then "query:after"                                        │
└─────────────────────────────────────────────────────────────────┘
```

### Why AST-first?

The query is never a string until the very last step. This means:

- **Plugins can rewrite queries** — add WHERE clauses, prefix schemas, transform joins
- **Hooks can inspect and modify** — logging, tracing (root statement only), before the plugins
- **Normalize simplifies** — flattening, TRUE conjuncts, integer constants; never a predicate or a parameter
- **Rewrite rules are opt-in** — `optimize: { rules }`, run before the plugins
- **Printers are swappable** — same AST, different SQL per dialect
- **No SQL injection** — values are always parameterized

### Key design decisions

- **Params at print time** — no global state, no index tracking during build
- **Immutable builders** — every method returns a new instance
- **Scope callbacks** — `({ users }) => users.age.gt(18)` with full type safety
- **Phantom types** — `Expression<T>` carries type info with zero runtime cost
- **Dialect in the type** — a statement or function a database lacks does not compile there
- **NbE normalization** — exact simplification before printing
- **Compiled queries** — pre-bake SQL at setup, zero AST walk at runtime

---

## Acknowledgments

sumak wouldn't exist without the incredible work of these projects:

- **[Kysely](https://github.com/kysely-org/kysely)** — Pioneered the AST-first approach for TypeScript query builders. The immutable builder design and visitor-based printer architecture are directly inspired by Kysely.
- **[Drizzle ORM](https://github.com/drizzle-team/drizzle-orm)** — Proved that schema-as-code (no codegen) is the right developer experience. The column builder pattern in sumak follows Drizzle's lead.
- **[JOOQ](https://github.com/jOOQ/jOOQ)** — The original AST-first SQL builder (Java). Showed that a clean AST layer makes multi-dialect support elegant.
- **[SQLAlchemy](https://github.com/sqlalchemy/sqlalchemy)** — Demonstrated that separating the expression layer from the ORM layer gives maximum flexibility.

---

## License

[MIT](./LICENSE)
