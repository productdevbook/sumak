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
- [Quick Start](#quick-start)
- [Schema](#schema)
- [SELECT](#select)
- [WHERE Conditions](#where-conditions)
- [Joins](#joins)
- [Expressions](#expressions)
- [Functions](#functions)
- [Subqueries](#subqueries)
- [Set Operations](#set-operations)
- [CTEs (WITH)](#ctes-with)
- [Conditional / Dynamic Queries](#conditional-dynamic-queries)
- [Cursor Pagination](#cursor-pagination)
- [Raw SQL](#raw-sql)
- [INSERT](#insert)
- [UPDATE](#update)
- [DELETE](#delete)
- [ON CONFLICT / Upsert](#on-conflict-upsert)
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

## Quick Start

Describe the database with `defineSchema`, create an instance with `sumak`, and write queries. Every table, column and type comes from the schema; there is no code generation step.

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
> Coming from sumak 0.5? In 0.6 a column has a TypeScript key and a database name (`casing`, `.name()`), a dialect carries the server version it targets, MariaDB is a flavor of the MySQL dialect, and a statement over a database limit throws when it is compiled. See [MIGRATION.md](./MIGRATION.md#05-to-06); it also has the guides [from 0.4](./MIGRATION.md#04-to-05), [from 0.3](./MIGRATION.md#03-to-04) and [from 0.2](./MIGRATION.md#02-to-03), with every breaking change before and after.

The examples below use the schema above, the PostgreSQL dialect, and `db` as defined here, unless a section says otherwise.

### Options of `sumak()`

`sumak()` throws `InvalidConfigError` for a key it does not know, with the nearest known one when there is one: `unknown option "optimise" (did you mean "optimize"?)`.

| Option          | Default              | What it does                                                                                                                                 |
| --------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `dialect`       | none                 | Required. `pgDialect()`, `mysqlDialect()`, `sqliteDialect()` or `mssqlDialect()`; each takes the server version (see [Dialects](#dialects)). |
| `schema`        | none                 | Required. The `defineSchema()` value.                                                                                                        |
| `plugins`       | `[]`                 | Plugins, applied in order.                                                                                                                   |
| `hooks`         | none                 | Lifecycle hooks registered at construction; `db.hook()` adds more later.                                                                     |
| `driver`        | none                 | Enables `.many()`, `.one()`, `.first()`, `.exec()` and `db.transaction()`.                                                                   |
| `onQuery`       | none                 | Called around every driver call; errors it throws are swallowed.                                                                             |
| `normalize`     | `true`               | Exact normalisation of the final statement; `false` skips it, an object picks passes.                                                        |
| `optimize`      | none                 | `{ rules, maxIterations? }`: rewrite rules run before the plugins. No rule runs by default.                                                  |
| `maxParameters` | the database's limit | The most values one statement may bind; see [Limits](#limits).                                                                               |

## Schema

`defineSchema` takes the tables and, optionally, `casing`, enums, namespaces (`schemas`), `sequences`, `roles`, `grants`, views, functions, triggers, row level security and policies. It returns one frozen value that `sumak()`, the migration diff, the CLI and `generateSchemaCode` all read. Namespaces, sequences, roles and tables in another database are in [Migrations](#namespaces-and-sequences).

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
- Also: `.unique()`, `.check()`, `.onDelete()`, `.onUpdate()`, `.comment()`. Table level constraints, composite keys and indexes go through `defineTable(name, columns, { constraints, indexes })`.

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
      ref: bigint().generatedByDefaultAsIdentity(),
      title: text().notNull(),
    },
  },
})
// PostgreSQL: "id" integer GENERATED ALWAYS AS IDENTITY (START WITH 1000) PRIMARY KEY NOT NULL
// SQL Server: [id] int IDENTITY(1000,1) PRIMARY KEY NOT NULL
```

- `generatedAlwaysAsIdentity()`: the column is absent from insert and update rows, like `generatedAlwaysAs`; writing it throws `GeneratedColumnError`. `.overridingSystemValue()` before `.values()` lets an insert give it (PostgreSQL).
- `generatedByDefaultAsIdentity()`: optional on insert, writable on update. PostgreSQL only; SQL Server refuses it when DDL is printed (an IDENTITY column there refuses a value), and the message names `generatedAlwaysAsIdentity()`.
- Options: `startWith`, `incrementBy`; PostgreSQL also `minValue`, `maxValue`, `cache` and `cycle`. SQL Server takes the first two and throws `UnsupportedDialectFeatureError` for the rest. MySQL and SQLite throw it for any identity column and name `serial()`.
- A column cannot be an identity and also have `.defaultTo()` or `generatedAlwaysAs()`: `defineSchema()` throws `InvalidSchemaError`.
- A migration compares the kind (always or by default), not the options: they are creation parameters. A `serial` that becomes an identity column is four steps in one plan, not gated by `allowDestructive`: `DROP DEFAULT`, `DROP SEQUENCE`, `ADD GENERATED` and a `setval` that moves the sequence past the rows that exist. `ALWAYS` and `BY DEFAULT` swap with `SET GENERATED`. An identity column that becomes a `serial` throws `InvalidMigrationPlanError`; one that becomes a plain column is `DROP IDENTITY` and needs `allowDestructive`. SQL Server cannot add or change an IDENTITY in place (`InvalidMigrationPlanError`: rebuild the table); its `IDENTITY(1,1)` is a `serial()`.
- `introspectPg` and `sumak introspect` write `generatedAlwaysAsIdentity()` or `generatedByDefaultAsIdentity()`, with `startWith` and `incrementBy` when they are not 1.

#### Application-side defaults

`$defaultFn(fn)` makes the column optional on insert and binds `fn()` once per row that lacks it. `$onUpdate(fn)` appends `column = fn()` to every UPDATE, upsert update, MERGE update, `softDelete()` and `restore()` that does not set the column. The value goes through the column's codec like any other.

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
db.update("notes")
  .set({ body: "yo" })
  .where(({ notes }) => notes.body.eq("hi"))
  .toSQL()
// UPDATE "notes" SET "body" = $1, "updated_at" = $2 WHERE ("body" = $3)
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

SQLite table options go on `defineTable`: `defineTable("kv", columns, { strict: true, withoutRowid: true })` prints `) STRICT, WITHOUT ROWID`. A STRICT table allows only INTEGER, REAL, TEXT, BLOB and ANY, so `boolean`, `smallint`, `integer` and `bigint` print INTEGER, `real` and `doublePrecision` print REAL, `bytea` and `blob` print BLOB and every other factory prints TEXT. WITHOUT ROWID needs a primary key and refuses `serial()`. A diff that would change either option throws `InvalidMigrationPlanError`; `introspect` reads both from `pragma_table_list` (SQLite 3.37 and later).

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

`oneOf` works on `text`, `varchar` and `char`. `enumType(...values)` is an alias, and a `namedEnum` column prints this form on MySQL, SQLite and SQL Server (PostgreSQL keeps its type). Adding a value diffs to `DROP CONSTRAINT` then `ADD CONSTRAINT` (`MODIFY COLUMN` on MySQL) and is not destructive; on SQLite that ALTER needs 3.53.0 and `applyMigration` refuses below it. MySQL outside strict mode stores `''` for a value not in the list; sumak does not set `sql_mode`.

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

### Enums, views, functions

`namedEnum(name, values)` is a PostgreSQL enum whose `.column()` is typed as the union of its values. Views are written as queries on the tables and the views before them; a view's row type is the row of its query, and a view can be selected from and joined but not written. See [Schema as code](#schema-as-code).

## SELECT

```ts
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
// SELECT DISTINCT "name" FROM "users" ORDER BY "name" ASC LIMIT 10 OFFSET 20
```

`limit` and `offset` take a non-negative safe integer. `-1`, `1.5`, `NaN` and a string throw `InvalidArgumentError`, so a page size from user input has to be checked before it gets here. Window frame offsets follow the same rule.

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

`%` and `_` in the pattern are wildcards. To match user text literally, run it through `escapeLike(text, escape = "\\")` and pass the same character as `escape`: `like` then prints `ESCAPE '<c>'` on every database, so the pattern means the same everywhere. Without `escape`, PostgreSQL, MySQL and MariaDB read a backslash as the escape and SQLite and SQL Server have none. `escapeLike` also escapes `[`, a wildcard on SQL Server. An `escape` that is not one character, is NUL, or is `%`, `_` or `[` throws `InvalidArgumentError`.

```ts
import { escapeLike } from "sumak"

const term = "50%" // user text

db.selectFrom("users")
  .select("id")
  .where(({ users }) => users.name.like(`${escapeLike(term, "!")}%`, { escape: "!" }))
  .toSQL()
// SELECT "id" FROM "users" WHERE ("name" LIKE $1 ESCAPE '!')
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

Joining a name that is already in the query throws and says to pass an alias. A derived table, a `values()` source or a CTE is joined like a table; `innerJoinLateral`, `leftJoinLateral` and `crossJoinLateral` take a callback that returns the derived table and may read the tables before it.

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

`jsonValue` (PostgreSQL, MySQL, SQL Server), `jsonQuery` and `jsonExists` (PostgreSQL, SQL Server), `jsonBuildObject` and `toJson` (PostgreSQL) are functions; see [Functions](#functions).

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

`array`, `arrayContains`, `arrayContainedBy`, `arrayOverlaps`, `arrayAppend`, `arrayPrepend`, `arrayCat`, `arrayLength`, `arrayPosition`, `arrayPositions`, `arrayRemove`, `arrayReplace`, `arrayToString`, `unnest`, `anyOf` and `allOf` are exported from `sumak/pg` only.

## Functions

About 115 SQL functions, each defined once. They accept an expression or a plain value (bound as a parameter) and return an `Expression` with a null-aware type: `sum` is `number | null`, `count` is `number`, `upper(x)` is null only when `x` can be.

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

Aggregate options are methods: `count(x, { distinct: true })`, `.filter(condition)`, `.orderBy(...)` and `.withinGroup(...)`.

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

`rowNumber`, `rank`, `denseRank`, `ntile`, `lag`, `lead`, `firstValue`, `lastValue`, `nthValue`, and every aggregate, become window functions with `.over(...)`. A window is `{ partitionBy, orderBy, frame }`, or the name of one declared with `.window(name, spec)`.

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

`upper`, `lower`, `concat`, `substring`, `trim`, `ltrim`, `rtrim`, `length`, `replace`, `position`, `overlay`, `reverse`, `regexpReplace`, `regexpLike`, `regexpMatches`, `regexpSubstr`. `length()` counts characters on every database (SQL Server's `LEN` ignores trailing spaces).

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

`abs`, `round`, `ceil`, `floor`, `power`, `sqrt`, `ln`, `log` (base 10), `exp`, `sign`, `pi`, `degrees`, `radians`, `sin`, `cos`, `tan`, `greatest`, `least`.

```ts
import { round, greatest } from "sumak/pg"

db.selectFrom("posts")
  .select(({ posts }) => ({ avgViews: round(posts.views, 1), top: greatest(posts.views, 10) }))
  .toSQL()
// SELECT ROUND("views", 1) AS "avgViews", GREATEST("views", $1) AS "top" FROM "posts"
// params: [10]
```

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

`now`, `currentTimestamp`, `extract`, `dateTrunc`, `age`, `dateAdd`, `dateSub`.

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

## Cursor Pagination

`cursor(by, { after | before, limit })` pages on the ordering keys. It adds the keyset condition, the ordering and the limit. Several keys expand to `a > ? OR (a = ? AND b > ?)`, which every database accepts. The values are typed by the keys and cannot be null. Give `after` or `before`, not both.

`cursor` owns the ordering: it throws after `orderBy()`, so put the ordering in the keys. A `before` page is read in reverse order and its rows come back in the order of an `after` page.

```ts
// First page
db.selectFrom("users")
  .select("id", "name")
  .cursor(({ users }) => users.id, { limit: 20 })
  .toSQL()
// SELECT "id", "name" FROM "users" ORDER BY "id" ASC LIMIT 20

// Next page, after the last id seen
db.selectFrom("users")
  .select("id", "name")
  .where(({ users }) => users.active.eq(true))
  .cursor(({ users }) => users.id, { after: 41, limit: 20 })
  .toSQL()
// SELECT "id", "name" FROM "users" WHERE (("active" = $1) AND ("id" > $2)) ORDER BY "id" ASC LIMIT 20
// params: [true,41]

// Two keys: descending views, then id
db.selectFrom("posts")
  .select("id", "title")
  .cursor(({ posts }) => [posts.views.desc(), posts.id], { after: [100, 7], limit: 20 })
  .toSQL()
// SELECT "id", "title" FROM "posts" WHERE (("views" < $1) OR (("views" = $2) AND ("id" > $3))) ORDER BY "views" DESC, "id" ASC LIMIT 20
// params: [100,100,7]

// The page before id 41; rows are returned in ascending order when the query runs
db.selectFrom("users")
  .select("id", "name")
  .cursor(({ users }) => users.id, { before: 41, limit: 20 })
  .toSQL()
// SELECT "id", "name" FROM "users" WHERE ("id" < $1) ORDER BY "id" DESC LIMIT 20
// params: [41]
```

## Raw SQL

### `sql` tagged template

An interpolated value is bound as a parameter. An interpolated expression is embedded where it stands. `sql` returns an `Expression`, so it works in `select`, `where` and everywhere else. The type argument is the type you claim for the result.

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

`sql.ref(name, table?)` and `sql.table(name, schema?)` are quoted identifiers, `sql.lit(value)` writes a literal into the text.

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
// SELECT "id" FROM "users" WHERE "users"."meta" = $1
// params: ["{\"plan\":\"pro\"}"]

db.selectFrom("users")
  .select("id")
  .where(({ users }) => sql<boolean>`${users.id} = ANY(${sql.array([1, 2, 3])})`)
  .toSQL()
// SELECT "id" FROM "users" WHERE "users"."id" = ANY($1)
// params: [[1,2,3]]
```

### `sql.unsafe()` and `unsafeSqlFn()` escape hatches

> [!WARNING]
> `sql.unsafe(text)` puts its argument into the SQL with **no validation and no parameterization**. Never pass user input: it is a SQL injection vector. Use it for constant text (SQL keywords, column lists, `ARRAY[...]` literals). For a function call with parameterized arguments, `sqlFn(name, ...args)` only lets you choose the function name, and `unsafeSqlFn` skips even the name check.

```ts
import { sql } from "sumak"

const ordering = "created_at DESC" // constant text only

db.selectFrom("users")
  .select("id")
  .orderBy(() => sql.unsafe(ordering))
  .toSQL()
// SELECT "id" FROM "users" ORDER BY created_at DESC ASC
```

To find every place raw SQL enters a codebase, scan the AST in CI with `findRawNodes(node)` / `hasRawNodes(node)` (both take the node from `.build()`), or install `setUnsafeWarnHandler(handler)` in development to be told when `unsafeSqlFn` runs.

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

`.defaultValues()`, `.orIgnore()` and `.orReplace()` (SQLite), `.overridingSystemValue()` and `.overridingUserValue()` (PostgreSQL) cover the remaining forms. Call `.overridingSystemValue()` before `.values()` to give a `generatedAlwaysAsIdentity()` column. `returning`, `returningAll` and the row-returning `many` / `one` / `first` exist where the database has `RETURNING` (PostgreSQL, SQLite) or `OUTPUT` (SQL Server, printed for you). On MySQL they do not compile.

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

`from` exists on PostgreSQL, SQLite and SQL Server; on MySQL, join instead (`innerJoin`). Name the extra table first; then the callbacks see it.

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

// DELETE ... USING (PostgreSQL; MySQL and SQL Server join instead)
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

## ON CONFLICT / Upsert

One method for every database: `onConflict(columns)` then `doNothing()` or `doUpdate(set, where?)`. It prints `ON CONFLICT` on PostgreSQL and SQLite and `ON DUPLICATE KEY UPDATE` on MySQL; on SQL Server it does not compile (use MERGE). `{ constraint }` is PostgreSQL only. The callback of `doUpdate` sees the table and `excluded`, the row that was not inserted. On MySQL `excluded.name` prints through a row alias; MariaDB has no alias and prints `VALUES(c)`.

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

`mode` is `"update"`, `"share"`, `"no_key_update"` or `"key_share"`. `skipLocked` and `noWait` are exclusive; `of` names the tables to lock.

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

- **Statements.** `returning` on MySQL, `onConflict` on SQL Server, `mergeInto` on MySQL and SQLite, `update().from()` on MySQL, `deleteFrom().using()` outside PostgreSQL are type errors. The message names the feature and the dialect, for example `RETURNING is not available on mysql`.
- **Functions.** A function a database lacks is not exported from its entry: `import { arrayAgg } from "sumak/mysql"` is an import error.
- **Clauses and forms.** The rest (a `FULL JOIN` on MySQL, `lock()` on SQLite, `distinctOn` outside PostgreSQL, `forSystemTime` outside SQL Server) throws `UnsupportedDialectFeatureError` when the query is compiled. Nothing is printed that the database cannot run.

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

`flavor: "mariadb"` makes the MySQL dialect print what MariaDB runs: `RETURNING` on `INSERT` and `DELETE` (on `UPDATE` from 13.0), `LOCK IN SHARE MODE` for a shared lock, a `VALUES` table without `ROW`. What MariaDB lacks (`CAST(… AS JSON)`, `ANY_VALUE`, `LATERAL`, `GROUPING()`, `REGEXP_LIKE`, `EXPLAIN ANALYZE`) throws. A MariaDB `RETURNING` runs through the `sumak/drivers/mysql2` driver, `.one()` and `.many()` included.

`db.dialect.capabilities` is a frozen record of the limits and forms of the database (`maxParameters`, `maxIdentifierLength`, `maxRowsPerValues`, `nativeBoolean`, `returning`, `upsert`, `transactionalDdl`, ...). sumak checks the parameter, row and name limits in it when a statement is compiled (see [Limits](#limits)).

```ts
db.dialect.capabilities.maxParameters // 65535 on PostgreSQL and MySQL, 32766 on SQLite, 2098 on SQL Server
db.dialect.capabilities.nativeBoolean // true on PostgreSQL only
```

### How a dialect prints

The same query is not printed the same everywhere; each printer follows what its parser accepts.

- **String literals.** A backslash is doubled only on MySQL, where it is an escape character. PostgreSQL, SQLite and SQL Server keep it as written. SQL Server literals carry `N`, so non-ASCII text survives. A NUL character throws.
- **JSON keys** are quoted as JSONPath members on MySQL and SQLite: `.text("a.b")` reads the key `a.b`.
- **SQL Server.** A boolean predicate in value position prints as `CASE WHEN … END`, `where(or())` prints `(1=0)`, and MERGE ends with `;`. `anyOf` and `allOf` take an array or a subquery and are exported from `sumak/pg`, `sumak/mysql` and `sumak/mssql`.
- **MySQL.** A multi-table UPDATE qualifies its SET columns and refuses `orderBy` and `limit`. The CTE of `INSERT … SELECT` goes where MySQL parses it: `insertInto().with().values()` throws, use `fromSelect`.
- **SQLite.** An upsert from a SELECT gets `WHERE true`, so `ON CONFLICT` is not read as a join.

### Where the functions exist

The MySQL column is the MySQL dialect, MariaDB included. A function MariaDB lacks throws at compile (see [Versions and MariaDB](#versions-and-mariadb)).

| Function                                                                                                                                   | PostgreSQL | MySQL | SQLite | SQL Server |
| ------------------------------------------------------------------------------------------------------------------------------------------ | :--------: | :---: | :----: | :--------: |
| aggregates, window functions, `coalesce`, `case_`, string, math, `extract`, `dateAdd`, `dateSub`, `textSearch`                             |    yes     |  yes  |  yes   |    yes     |
| `now`                                                                                                                                      |    yes     |  yes  |   no   |     no     |
| `stddev` / `variance` family, `bitAnd`, `bitOr`, `nthValue`, `regexpReplace`                                                               |    yes     |  yes  |  yes   |     no     |
| `stringAgg`                                                                                                                                |    yes     |  no   |   no   |    yes     |
| `percentileCont`, `percentileDisc`, `overlay`, `pi`                                                                                        |    yes     |  yes  |   no   |    yes     |
| `jsonValue`                                                                                                                                |    yes     |  yes  |   no   |    yes     |
| `jsonQuery`, `jsonExists`                                                                                                                  |    yes     |  no   |   no   |    yes     |
| `rollup`, `grouping`                                                                                                                       |    yes     |  yes  |   no   |    yes     |
| `cube`, `groupingSets`                                                                                                                     |    yes     |  no   |   no   |    yes     |
| `boolAnd`, `boolOr`                                                                                                                        |    yes     |  no   |  yes   |     no     |
| `regexpLike`, `regexpSubstr`                                                                                                               |    yes     |  yes  |   no   |     no     |
| `bitXor`                                                                                                                                   |     no     |  yes  |   no   |     no     |
| `mergeActionMssql`                                                                                                                         |     no     |  no   |   no   |    yes     |
| arrays, `arrayAgg`, `jsonAgg`, `jsonBuildObject`, `toJson`, `dateTrunc`, `age`, `regexpMatches`, `corr`, `regr*`, sequences, `mergeAction` |    yes     |  no   |   no   |     no     |

## Schema Builder (DDL)

The DDL builders live in `sumak/ddl`, so importing `sumak` does not bundle them. `ddl(db)` returns the schema builder for the instance's dialect, `compileDDL(db, node)` prints a DDL node, and `generateDDL(db)` prints `CREATE TABLE` and `CREATE INDEX` for every table of the schema. The instance supplies the dialect and the schema.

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
defineTable(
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

`generateDDL` keeps composite keys, checks, generated columns and expression defaults, and returns a `CREATE INDEX` statement after each table for the indexes it declares. For the schema at the top:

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
itself, so a query compiled on that instance compiles again at every call.

It also buys something the numbers above do not show, and this is the larger
half. A compiled query's SQL text is fixed, so it is sent to PostgreSQL as a
**named prepared statement** — parsed and planned once per connection, then
reused. Against pglite the same query costs 243µs prepared and 303µs not, and
that 60µs is twenty times what compiling ever cost. Nothing is required to opt
in: `.toCompiled()` carries a `statementName` and `sumak/drivers/pg` uses it.
Drivers that cannot keep prepared statements ignore it.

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
// SELECT "id" FROM "users" LIMIT 1000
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
// SELECT "id" FROM "users" LIMIT 1000

// An explicit limit is kept
db.selectFrom("users").select("id").limit(5).toSQL()
// SELECT "id" FROM "users" LIMIT 5
```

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

- the output is the column's value (`min`, `max`, `coalesce`, `nullif`, a `case` result, `cast` of the column): masked with the column's rule;
- `count()`, `sum()`, `avg()`, comparisons, `IN`, `BETWEEN`, `IS NULL`, `EXISTS` and `LIKE` do not carry the value: left as they are;
- anything else that reads the column (`concat`, `lower`, `||`, `jsonAgg`, `jsonBuildObject`, `->>`, a scalar subquery, an `sql` template that names the column by reference or by word, a `UNION` that puts it under another name, an output without a name) throws `RawResultNotScopedError` (`SUMAK_RESULT_NOT_SCOPED`), naming the output and the column. A column name sumak cannot resolve to a table counts as the column.

List `dataMasking` before any plugin that renames outputs: when an output that holds a configured column is not in the row under its own name, it throws. A view is not resolved to the tables behind it, so add a rule for the name the view gives the column.

`.many()`, `.one()`, `.first()`, `.stream()`, compiled queries, `db.prepared()` and `returning` behave the same. The rows of `db.raw` have no column map: by default (`raw: "throw"`) the plugin throws `RawResultNotScopedError` when rows come back and none of the configured columns is among them, instead of returning the data unmasked; `dataMasking({ rules, raw: "byName" })` masks the configured names and returns the other columns as they are.

### subjectType (CASL / authorization)

Stamp every row coming back from a mapped table with a stable subject-type string. Authorization libraries like CASL can then match rules against the row directly, without the caller having to wrap results in `as(row, "Message")`.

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

`defaults({ table: { column: () => value } })` fills a column a `values()` call left out; `validators({ table: { column: (value) => true | "message" } })` throws `ValidationError` for a bad value; `normalizeStrings({ table: { column: ["trim", "lower"] } })` rewrites string values (`lower`, `upper`, `trim`, `trimStart`, `trimEnd`, `emptyToNull`, `collapseWhitespace`, or a function); `debugLogger({ sink, filter, slowQueryMs })` logs compiled and executed queries.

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

## Hooks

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

The options reach the driver, or the call throws before anything is sent. An option the dialect cannot honour is an error: `isolation` on SQLite, `deferrable` outside PostgreSQL, `consistentSnapshot` outside MySQL, `readOnly` on SQLite and SQL Server, `locking` outside SQLite. SQLite transactions begin with `BEGIN IMMEDIATE` unless `locking` says otherwise. `{ signal }` takes an `AbortSignal`: when it fires, the call rejects with `AbortError` and the transaction does not commit.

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

**What the driver must do.** A driver is _pooled_ by default: calls may land on different connections, so BEGIN, the statements and COMMIT could be split. A pooled driver therefore needs `transaction()` (and `pin()` for `db.connection`), or `db.transaction()` throws `TransactionNotSupportedError`. A driver that declares `connection: "single"` has one connection: sumak sends BEGIN, COMMIT and ROLLBACK itself and makes transactions and outside calls wait for each other. The four drivers in `sumak/drivers/*` do one or the other; see [Executing Queries](#executing-queries-driver). A compiled query built outside the block must go through `trx.prepared(query)` (see [Compiled Queries](#compiled-queries)).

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

// MySQL: START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY
mysqlDb.compile(tx.begin({ consistentSnapshot: true, readOnly: true }))

// SQLite: BEGIN IMMEDIATE (or DEFERRED / EXCLUSIVE)
sqliteDb.compile(tx.begin({ locking: "IMMEDIATE" }))

// SQL Server: SNAPSHOT isolation
mssqlDb.compile(tx.setTransaction({ isolation: "SNAPSHOT" }))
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

By default, sumak just builds SQL and you execute it. Pass a `Driver` to `sumak({ …, driver })` and every builder gets async execute methods. The `sumak/drivers/*` entries adapt the common clients (`pgDriver`, `mysql2Driver` for MySQL and MariaDB, `betterSqlite3Driver`, `mssqlDriver`):

```ts
import { Pool } from "pg"
import { sumak } from "sumak"
import { pgDriver } from "sumak/drivers/pg"
import { pgDialect } from "sumak/pg"

const pool = new Pool({ connectionString: process.env.DATABASE_URL })
const live = sumak({ dialect: pgDialect(), schema, driver: pgDriver(pool) })
```

On SQL Server, pass the `mssql` module as `types` and every parameter that meets a known column is bound as that column's type (`VarChar(n)`, `DateTime2`, `BigInt`, `Decimal(p, s)`), so a `datetime2` keeps its milliseconds and an index on a `varchar` column stays usable. A value the column type would cut or round (41 characters for a `varchar(40)`) is bound untyped. The types are in `CompiledQuery.paramTypes`:

```ts
import sql from "mssql"
import { mssqlDriver } from "sumak/drivers/mssql"

const driver = mssqlDriver(await sql.connect(process.env.DATABASE_URL!), { types: sql })
```

A driver is any object with `query(sql, params)` and `execute(sql, params)`, plus one thing about its connections. For a single client, declare `connection: "single"`:

```ts
import { Client } from "pg"
import type { Driver } from "sumak"

const client = new Client({ connectionString: process.env.DATABASE_URL })
await client.connect()

const driver: Driver = {
  connection: "single",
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

For a pool, `query` and `execute` may use any connection, so the driver also implements `transaction(fn, options)`. It checks out one connection, begins with **every** option or rejects before sending anything, calls `fn` once with a driver bound to that connection, commits when `fn` resolves, rolls back when it rejects, and releases the connection. A connection whose COMMIT or ROLLBACK failed is destroyed, not released. `pin(fn, options)` does the same without a transaction, for `db.connection()` and the migration lock.

```ts
import { Pool } from "pg"
import type { Driver } from "sumak"

const pool = new Pool({ connectionString: process.env.DATABASE_URL })

function on(target: Pick<Pool, "query">): Driver {
  return {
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

// Stream rows without holding them all in memory
for await (const row of db.selectFrom("users").select("id").stream()) {
  console.log(row.id)
}
```

`.stream()` runs the result plugins on one row at a time, so a plugin with `transformResult` must declare `perRow: true` (it changes each row on its own); otherwise `.stream()` throws `InvalidConfigError` when called, before a row is read. `dataMasking` and `subjectType` declare it. When the driver has no `stream()`, the buffered fallback checks the signal between rows and throws `AbortError` once it fires.

Every execute method takes `{ signal }` to cancel the query with an `AbortSignal` (`AbortError` is thrown, and `withSignal` is exported for drivers). Without a driver, `.many()` / `.one()` / `.first()` / `.exec()` throw `MissingDriverError`; `.toSQL()` still works.

`.many()`, `.one()` and `.first()` on an INSERT, UPDATE, DELETE or MERGE need `returning()` or `returningAll()`. Without it the call is a type error, and a JavaScript caller gets `NoReturningError` before anything is sent: `INSERT without RETURNING has no rows; use .exec()`. `.one()` throws `NotFoundError` for no row and `TooManyRowsError` for more than one; `.first()` returns `null` for no row.

`.exec()` on an INSERT also returns `insertId` on MySQL and SQLite: the generated id of a plain INSERT (no conflict clause) that inserted a row. A multi-row insert reports the first id on MySQL and the last on SQLite. It is a `number` when it is a safe integer and a `bigint` otherwise; mysql2 reads ids above 2^53 exactly only when the pool sets `supportBigNumbers` and `bigNumberStrings`. PostgreSQL and SQL Server have no `insertId` (the type has no such member): use `.returning()` there, or `.returning()` on SQLite when every id of a multi-row insert is needed.

`.first()` on a SELECT without a limit sends `LIMIT 1` (SQL Server `TOP 1`) and `.one()` sends `LIMIT 2`, so neither reads a whole table to return one row. An explicit `.limit()` is kept, and a set operation is sent as written. `.toSQL()` still prints the query without the limit; compiled queries and `db.prepared()` do the same.

`onQuery` is called around every driver call with `{ phase: "start" | "end" | "error", sql, params, durationMs?, rowCount?, error? }`. The `sumak/otel` entry has `createOtelListener` to turn these events into spans.

### Limits

A statement that binds more values than the database accepts throws `ParameterLimitError` when it is compiled, before anything is sent: `INSERT INTO "users" binds 70000 parameters; pg allows 65535. Split the rows into several inserts`. The limits are 65535 on PostgreSQL, MySQL and MariaDB, 32766 on SQLite and 2098 on SQL Server, which also accepts at most 1000 rows in one `INSERT ... VALUES` (`kind: "rows"`). `LIMIT` and `OFFSET` are printed as numbers and do not count. `sumak({ maxParameters })` sets another limit, for a pooler that allows less or a server that allows more. `db.compile()`, `.toSQL()`, `.toCompiled()` and `db.prepared()` all check once, when the statement is compiled; a compiled query is not checked again on each call.

A name longer than the database allows throws `IdentifierTooLongError` when the SQL is printed: 63 bytes on PostgreSQL (a longer name would be cut silently), 64 characters on MySQL and MariaDB, 128 on SQL Server; aliases may be 63 bytes, 255 characters and 128 characters. SQLite has no limit. The error has the `unit` it counted in. Names that sumak generates for column constraints stay within 63 bytes: a longer one becomes a 54-byte prefix, `_` and 8 hex digits, the same on every run.

### Error model

Every error sumak creates is a `SumakError` with a stable `code`; switch on the code or the class, not on the message. `SumakErrorCode` is the union of the codes, and a code never changes within a major version. `SecurityError` and `UnexpectedRowCountError` are abstract parents with no code of their own. An error thrown by code you supplied (a hook, a plugin option, the `error` callback of `.one()`) passes through unchanged.

```ts
import { SumakError } from "sumak"

try {
  await db.selectFrom("users").select("id").one()
} catch (error) {
  if (error instanceof SumakError && error.code === "SUMAK_ROW_NOT_FOUND") return null
  throw error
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
| `SUMAK_CONNECTION_CLOSED`         | `ConnectionClosedError`          | `sumak`         | A pinned instance is used after its `db.connection()` callback settled.                                                         |
| `SUMAK_CONNECTION_UNSUPPORTED`    | `ConnectionNotSupportedError`    | `sumak`         | `db.connection()` or a migration lock on a driver that cannot pin a connection.                                                 |
| `SUMAK_CONTEXT_MISSING`           | `MissingContextError`            | `sumak`         | A plugin needs request context that is not there.                                                                               |
| `SUMAK_CURSOR_INVALID`            | `InvalidCursorError`             | `sumak`         | `.page()` got a cursor that is damaged, of another ordering, or signed with another secret.                                     |
| `SUMAK_DDL_INVALID`               | `InvalidDdlError`                | `sumak`         | A DDL builder or node is incomplete or contradictory.                                                                           |
| `SUMAK_DIALECT_IDENTIFIER_LENGTH` | `IdentifierTooLongError`         | `sumak`         | A table, column or alias is longer than the database allows: 63 bytes on PostgreSQL, 64 characters on MySQL, 128 on SQL Server. |
| `SUMAK_DIALECT_PARAM_LIMIT`       | `ParameterLimitError`            | `sumak`         | A statement binds more values than the database accepts, or an `INSERT … VALUES` has more rows than SQL Server's 1000.          |
| `SUMAK_DIALECT_UNSUPPORTED`       | `UnsupportedDialectFeatureError` | `sumak`         | The dialect cannot express the statement or option.                                                                             |
| `SUMAK_DRIVER_MISSING`            | `MissingDriverError`             | `sumak`         | A method that runs a statement is called on an instance built without `driver`.                                                 |
| `SUMAK_EXPR_INVALID`              | `InvalidExpressionError`         | `sumak`         | An expression or function call is malformed.                                                                                    |
| `SUMAK_INTERNAL_BUG`              | `InternalError`                  | `sumak`         | An invariant of sumak itself failed; a sumak bug, never caused by user input.                                                   |
| `SUMAK_MIGRATE_DESTRUCTIVE`       | `DestructiveMigrationError`      | `sumak/migrate` | The diff drops data and `allowDestructive` is not set.                                                                          |
| `SUMAK_MIGRATE_DRIVER_REQUIRED`   | `MigrationRequiresDriverError`   | `sumak/migrate` | `applyMigration`, `runPlan` or `readLiveSchema` without a driver.                                                               |
| `SUMAK_MIGRATE_ENUM`              | `EnumMigrationError`             | `sumak/migrate` | An enum change cannot be planned.                                                                                               |
| `SUMAK_MIGRATE_LOCK_TIMEOUT`      | `MigrationLockTimeoutError`      | `sumak/migrate` | Another migration holds the migration lock; nothing was applied.                                                                |
| `SUMAK_MIGRATE_PLAN_INVALID`      | `InvalidMigrationPlanError`      | `sumak/migrate` | A plan cannot be built from the two schemas.                                                                                    |
| `SUMAK_MIGRATE_RENAME`            | `MigrationRenameError`           | `sumak/migrate` | A `renames` entry names nothing.                                                                                                |
| `SUMAK_MIGRATE_STEP_FAILED`       | `MigrationStepError`             | `sumak/migrate` | A migration statement failed.                                                                                                   |
| `SUMAK_PARAM_TYPE`                | `InvalidParameterError`          | `sumak`         | A bound value is not one sumak binds.                                                                                           |
| `SUMAK_QUERY_ALL_ROWS`            | `AllRowsError`                   | `sumak`         | An UPDATE or DELETE has no filter of its own and no `.allRows()`.                                                               |
| `SUMAK_QUERY_CONFLICT`            | `ConflictingClausesError`        | `sumak`         | Two parts of one statement exclude each other or repeat a name.                                                                 |
| `SUMAK_QUERY_EMPTY`               | `EmptyQueryError`                | `sumak`         | A builder lacks something the statement needs: no column, no row, no WHEN branch.                                               |
| `SUMAK_QUERY_GENERATED_COLUMN`    | `GeneratedColumnError`           | `sumak`         | `values()`, `set()` or an upsert writes a `generatedAlwaysAs` column.                                                           |
| `SUMAK_QUERY_INVALID`             | `InvalidQueryError`              | `sumak`         | The parts of a statement are valid and the statement is not.                                                                    |
| `SUMAK_QUERY_NO_RETURNING`        | `NoReturningError`               | `sumak`         | `.many()`, `.one()` or `.first()` on a write without `returning()`.                                                             |
| `SUMAK_QUERY_UNKNOWN_ALIAS`       | `UnknownAliasError`              | `sumak`         | A callback or `selectAll()` names an alias that is not in scope.                                                                |
| `SUMAK_QUERY_UNKNOWN_COLUMN`      | `UnknownColumnError`             | `sumak`         | `values()`, `set()`, an upsert or MERGE names a column the table does not have.                                                 |
| `SUMAK_RESULT_DECODE`             | `ResultDecodeError`              | `sumak`         | A value a driver returned cannot become the type its column declares.                                                           |
| `SUMAK_RESULT_INVALID`            | `ResultValidationError`          | `sumak`         | A row does not match the schema of `.validateWith()`.                                                                           |
| `SUMAK_RESULT_NOT_SCOPED`         | `RawResultNotScopedError`        | `sumak`         | `dataMasking` got the rows of a raw statement with none of its columns among them.                                              |
| `SUMAK_ROW_CROSS_TENANT_JOIN`     | `CrossTenantJoinError`           | `sumak`         | `multiTenant({ strict: true })` sees a listed and an unlisted table in one SELECT.                                              |
| `SUMAK_ROW_NOT_FOUND`             | `NotFoundError`                  | `sumak`         | `.one()` got no row.                                                                                                            |
| `SUMAK_ROW_SCOPE`                 | `RowScopeError`                  | `sumak`         | A row-scope plugin cannot filter a listed table in some position.                                                               |
| `SUMAK_ROW_TOO_MANY`              | `TooManyRowsError`               | `sumak`         | `.one()` got more than one row.                                                                                                 |
| `SUMAK_RUN_ABORTED`               | `AbortError`                     | `sumak`         | The caller's `AbortSignal` fired; `name` stays `"AbortError"`.                                                                  |
| `SUMAK_SCHEMA_INVALID`            | `InvalidSchemaError`             | `sumak`         | `defineSchema()` or a chained call got a contradiction.                                                                         |
| `SUMAK_SECURITY_UNSAFE_INPUT`     | `UnsafeInputError`               | `sumak`         | An identifier, function name, operator, type name or literal that sumak will not print.                                         |
| `SUMAK_TX_CLOSED`                 | `TransactionClosedError`         | `sumak`         | A transaction-scoped instance is used after its transaction ended.                                                              |
| `SUMAK_TX_NESTED_OPTIONS`         | `NestedTransactionOptionsError`  | `sumak`         | A nested `transaction()` got options.                                                                                           |
| `SUMAK_TX_ROLLED_BACK`            | `TransactionRolledBackError`     | `sumak`         | PostgreSQL answered COMMIT with ROLLBACK.                                                                                       |
| `SUMAK_TX_UNSUPPORTED`            | `TransactionNotSupportedError`   | `sumak`         | `db.transaction()` on a pooled driver without `transaction()`.                                                                  |
| `SUMAK_VALIDATION_FAILED`         | `ValidationError`                | `sumak`         | A `validators()` predicate rejected a value at compile time.                                                                    |

<!-- error-table:end -->

Notes on the classes:

- `MissingDriverError` — a builder was asked to execute but no driver is configured.
- `NotFoundError` and `TooManyRowsError`, both `UnexpectedRowCountError` — `.one()` saw 0 or more than 1 rows. `.one({ error: ({ rowCount, sql }) => new HttpError(404) })` throws your own error instead.
- `UnsupportedDialectFeatureError` — the query uses something the dialect lacks, or a transaction option the dialect cannot honour.
- `TransactionNotSupportedError` — `db.transaction()` on a pooled driver that has no `transaction()`.
- `TransactionClosedError` / `ConnectionClosedError` — a handle from `db.transaction()` or `db.connection()` was used after its block ended.
- `MigrationStepError`, `MigrationRenameError`, `DestructiveMigrationError`, `MigrationRequiresDriverError` — from `sumak/migrate`. See [Migrations](#migrations).
- `SecurityError` — base class of the errors below.
- `RowScopeError` — `multiTenant` or `caslAuthz` could not scope a listed table, the tenant id is missing, or a statement writes another tenant's id. Fields: `plugin`, `table`, `reason`. See [`multiTenant`](#multitenant).
- `CrossTenantJoinError` — `multiTenant({ strict: true })` saw a listed and an unlisted table in one SELECT.
- `ForbiddenByCaslError` — no CASL rule allows the action. See [`caslAuthz`](#caslauthz-casl-rules--ast-where-injection).

Driver errors (connection loss, constraint violations, etc.) surface unchanged so retry and observability wrappers keep working.

---

## Migrations

sumak ships a structural schema-diff engine: give it two schemas and it returns the DDL steps to go from one to the other. The migration functions are in `sumak/migrate`.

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

- **Transaction.** The `transaction` option defaults to what the dialect supports. PostgreSQL, SQLite and SQL Server run the steps in one transaction and roll back on any failure. MySQL commits each DDL statement itself, so it is never wrapped in BEGIN, and `transaction: true` there throws before anything runs.
- **Lock.** It takes an advisory lock so two deploys cannot interleave; `lock: false` skips it. The lock is held on the connection that runs the migration, so it cannot leak into the pool. That needs `Driver.pin()` or `connection: "single"`, or `lock: false`. SQLite's only lock is the transaction itself, so `transaction: false` there needs `lock: false` too.
- **A failed step** throws `MigrationStepError` with `index`, `total`, `sql`, `applied` (the statements that stay applied) and `transactional`; the driver error is its `cause`.

```ts norun
import { applyMigration } from "sumak/migrate"

const { applied, statements } = await applyMigration(live, before, after)
```

`diffSchemas`, `planMigration` and `applyMigration` take a `defineSchema()` value or a plain tables record on either side. `runPlan(db, plan)` runs a plan you made earlier.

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

A NOT NULL column without a default cannot be added to a table that has rows. Give it a value with `backfill`: the column is added nullable, every row is set to the expression, and the column is made NOT NULL. On SQLite, which cannot change nullability, the expression becomes the column's default. Without an entry the diff throws.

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
import { defineSchema, defineTable, integer, serial } from "sumak"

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
// SQL Server: SELECT [id] FROM [Billing].[dbo].[invoices]
```

SQL Server prints `[catalog].[schema].[table]`, the schema defaulting to `dbo`. MySQL prints a backtick-quoted `catalog.table`; there a database is the schema level, so a catalog together with a schema-qualified key throws `InvalidSchemaError` when `sumak()` is created. PostgreSQL and SQLite throw `UnsupportedDialectFeatureError` when a statement that names the table is printed. A plugin names the table by its key: `multiTenant({ tables: ["dbo.invoices"] })` for the key `"dbo.invoices"`. The namespace of such a key need not be in `schemas`.

### Foreign keys, MySQL types and existing databases

A column-level `.references()` creates a real, named foreign key on every dialect, MySQL included (<table>_<column>_fkey). A `serial()` column on MySQL is `int AUTO_INCREMENT` (`bigserial()`: `bigint AUTO_INCREMENT`), so the referencing column is a plain `integer()` / `bigint()`. When the diff meets a database built with the old types or without the keys, it plans a column type change and an `ADD CONSTRAINT`; a type change that a foreign key blocks throws and names the key. [MIGRATION.md](./MIGRATION.md#ddl-and-migrations) lists the steps.

---

## Schema as code

`defineSchema` holds everything the database has, not only tables, so one value describes it and the migration diff compares two of them ([#91](https://github.com/productdevbook/sumak/issues/91)). The objects are typed calls chained on the schema, so a view's rows and a function's arguments are known to `sumak`:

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

- **Enums.** New values become `ALTER TYPE … ADD VALUE`, in position. Removing or reordering a value throws `EnumMigrationError`: PostgreSQL cannot do it without rebuilding the type. A removed enum is dropped, and refused while a column of the target schema still uses it.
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
- Data types, mapped back to sumak column factories.
- `notNull` / nullable, single- and multi-column `primaryKey`, `unique`, foreign keys (including composite) with `ON DELETE` / `ON UPDATE` actions.
- CHECK constraint bodies, from `pg_get_constraintdef` on PostgreSQL, `information_schema.check_constraints` on MySQL 8.0.16 and later, `sys.check_constraints` on SQL Server and `sqlite_master.sql` on SQLite.
- Named indexes: non-PK, non-UNIQUE indexes round-trip with their column order, `UNIQUE` flag, `USING` method (PostgreSQL, MySQL) and partial `WHERE` predicate. On PostgreSQL an index column that is an expression or has an option comes back as an object (`column` or `expression`, `direction`, `nulls`, `opclass`, `collate`), with `include` and `with`. An index it cannot read with certainty comes back as one `expression` entry and a line in `IntrospectedSchema.warnings`.
- `SERIAL` / `AUTOINCREMENT` detection: a `nextval(…)` default on PostgreSQL, `auto_increment` on MySQL, `is_identity` on SQL Server, pragma info on SQLite.
- Identity columns: PostgreSQL `GENERATED ALWAYS` or `BY DEFAULT AS IDENTITY` is written as `generatedAlwaysAsIdentity()` or `generatedByDefaultAsIdentity()`. A SQL Server `IDENTITY` with a seed or increment other than 1, or on `smallint`, is `generatedAlwaysAsIdentity({ startWith, incrementBy })`; `IDENTITY(1,1)` on `int` and `bigint` stays `serial()`.
- PostgreSQL arrays as `.array(n)`, and the factories of `sumak/pg` imported from there. A type with no factory (PostgreSQL `money`, MySQL `datetime(3)` or `timestamp`) is written as a `customType` declared at the top of the file.
- Column types of MySQL, SQLite and SQL Server: `tinyint`, `mediumint`, `decimal(p, s)`, `nvarchar(n)`, `datetime2`, `money` and `blob` are written with their own factories. MySQL `datetime(6)` is `timestamp()`.
- A MySQL `ENUM`, and on PostgreSQL and SQLite a CHECK named `<table>_<column>_check` that holds a text column to a list of values, is `text().oneOf([...])`.

### What `generateSchemaCode` emits

- `generateSchemaCode(found, { casing })` takes `"auto"` (the default), `"snake_case"` or `"none"`. With `auto`, a live schema whose columns all fit snake_case is written with `casing: "snake_case"` and camelCase keys; `none` keeps the database names as keys.
- Namespaces: `introspect(driver, "pg", { schema: ["public", "billing"] })` reads several, and the output has `schemas`, the qualified table keys and the sequences no column owns (see [Namespaces and sequences](#namespaces-and-sequences)).
- Roles: `introspect(driver, "pg", { roles: ["app_user"] })` reads those roles and their grants on the introspected tables, and the output has `roles` and `grants` (see [Roles and grants](#roles-and-grants)).
- `DEFAULT` literals (number, string, boolean, `NULL`) become `.defaultTo(<literal>)`. PostgreSQL `'x'::text` casts are accepted.
- The `now()` / `CURRENT_TIMESTAMP` / `CURRENT_DATE` / `CURRENT_TIME` family and `gen_random_uuid()` (PostgreSQL), `getdate()` / `newid()` and friends (SQL Server) become `.defaultTo(sql`…`)`. The output then starts with `import { sql } from "sumak"` next to the schema import.
- `serial` / `bigserial` defaults are implied by the column factory.
- A composite primary key or any CHECK constraint makes the table print with a `constraints` object holding `primaryKey` and `checks`. Check bodies are the raw SQL the catalog reports.

### Enums, views, functions, triggers, RLS and policies (PostgreSQL)

`introspectPg` also returns `enums`, `views`, `functions`, `triggers`, `rls` and `policies` (objects owned by an extension are skipped, views come in dependency order). When any exist, `generateSchemaCode` emits a `defineSchema({ … })` module with the chained `.functions()`, `.views()`, `.triggers()`, `.rls()` and `.policies()` calls, and enum columns become `<enum>.column()`. Tables-only output stays a plain schema. View queries, function bodies, trigger `WHEN` and policy `USING` / `WITH CHECK` are the SQL text the catalog reports, written with `fromSql`, `.rawBody()` and `sql` templates; plpgsql is not turned back into the typed builder.

Not recovered: materialized views and view options, languages other than `sql` and `plpgsql`, procedures, aggregates, `RETURNS TABLE`, function `SET` / cost / leakproof, trigger enabled state, constraint triggers, enums outside the schema, roles you did not ask for. A policy on a table without RLS is emitted as a TODO comment. Any other `DEFAULT` expression is kept as raw SQL in `defaultExpression`, and `generateSchemaCode` leaves the default out with a `// TODO: DEFAULT <expr>` comment after the column.

---

## CLI

A zero-dependency `sumak` command migrates a live database, generates migration SQL and introspects. Put a `sumak.config.ts` at the repo root:

```ts
// sumak.config.ts
import { Pool } from "pg"
import { defineConfig } from "sumak/cli"
import { pgDriver } from "sumak/drivers/pg"

import { catalog } from "./src/schema.ts" // defineSchema({ ... })

export default defineConfig({
  dialect: "pg",
  driver: () => pgDriver(new Pool({ connectionString: process.env.DATABASE_URL })),
  schema: () => catalog,
})
```

`schema()` returns a `defineSchema()` value, or a `sumak()` instance built from one. A plain `{ tables }` object is no longer accepted: wrap it in `defineSchema`. `namespace` picks the PostgreSQL schema (default `public`); `namespaces` lists more PostgreSQL schemas to read (`migrate` and `generate` default to the `schemas` of the schema definition); `outFile` is where `generate` and `introspect` write by default. Given a `defineSchema()` value, the CLI builds the dialect from `dialect` with its defaults: the oldest supported version, and the MySQL flavor for `"mysql"`. To target MariaDB or a newer version, return a `sumak()` instance: the CLI uses its dialect, and throws when it is for another database than `dialect` names.

```bash
sumak migrate plan           # print the DDL that would run; changes nothing
sumak migrate up             # apply it
sumak generate --out ./migrations/001_init.sql   # write the same DDL to a file
sumak introspect             # read the database, print a TypeScript schema
sumak introspect --out src/schema.generated.ts
```

`migrate` and `generate` read the live database and diff it against `schema()`, so `migrate plan` right after `migrate up` prints `-- no changes`. `migrate up` reads it inside the migration lock. This works on all four dialects. On MySQL the driver needs `transaction()`, because the read has to stay on one connection.

**What is managed.** Tables and columns always. Enums, views, functions, triggers, `rls` and `policies` only when `schema()` declares that kind: a kind that is absent leaves the live objects of that kind untouched, an empty one (`.views(() => ({}))`) drops them all. A schema with only `tables` never touches views.

**`--allow-destructive`.** A live object the schema does not contain (table, column, view, function, trigger, policy, enum, RLS setting) is dropped by the diff. Without the flag `up` and `generate` change nothing, list what would be dropped, and exit with an error. `plan` always prints the full plan and warns on stderr.

**Warnings.** Printed to stderr as `warning: …`. They name what cannot be compared with the live database:

- table and column comments, and materialized view definitions, are set only when created;
- on SQLite, constraints, defaults and column types of an existing table cannot be altered, and a column-level `.unique()`, `.references()` or `.check()` missing on an existing column is reported, not added (PostgreSQL, MySQL and SQL Server add it);
- on MySQL, an existing view is not compared with the schema, so a changed view definition is not migrated.

Views, policies, checks and defaults are compared as the database prints them. On PostgreSQL the schema is created in a scratch schema inside a transaction that is always rolled back; SQLite and SQL Server do the same with prefixed scratch tables, and MySQL uses temporary tables.

**Flags.** Each command declares its flags. `migrate` takes `--allow-destructive`, `--no-transaction` and `--no-lock` (skip the advisory lock); `generate` takes `--out <path>` and `--allow-destructive`; `introspect` takes `--out <path>`, `--print`, `--casing auto|snake_case|none` and, on PostgreSQL, `--roles a,b`; every command takes `--config <path>`. A boolean flag never takes the next token, so `sumak migrate --allow-destructive plan` runs `plan`. A value flag (`--out`, `--config`) needs one. An unknown flag, or a flag of another command, exits 1 with a suggestion:

```text
unknown flag --allow-destrucive (did you mean --allow-destructive?)
```

On SQLite `--no-transaction` also needs `--no-lock`, because its only lock is the transaction. MySQL is never wrapped in a transaction. `migrate plan` marks each destructive statement with a `-- destructive` line. The argv parser is a few dozen lines of TypeScript: no `commander` / `yargs` / `tsx` runtime deps.

`sumak introspect` writes a `defineSchema` module on PostgreSQL when the database has enums, views, functions, triggers, RLS or policies (see [Introspection](#introspection)).

### Reading the live schema from code

```ts norun
import { diffSchemas, readLiveSchema } from "sumak/migrate"

const live = await readLiveSchema(shopLive, catalog, { namespace: "public" }) // the instance has a driver
console.log(live.warnings, live.removals)
const nodes = diffSchemas(live.before, catalog, { allowDestructive: true })
```

`live.before` is the `before` side of the diff, `live.removals` lists the live objects the diff would drop, `live.warnings` is the list above.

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

Seven runnable integration recipes in [`examples/`](./examples). All target **Node 24+**. Each directory has a `sumak.config.ts` wired to the CLI (`bun run migrate`) and a README calling out the runtime-specific gotchas.

| directory                                          | stack                      |
| -------------------------------------------------- | -------------------------- |
| [`express/`](./examples/express)                   | Express 5 + pg             |
| [`fastify/`](./examples/fastify)                   | Fastify 5 + pg             |
| [`aws-lambda/`](./examples/aws-lambda)             | AWS Lambda + pg            |
| [`nextjs/`](./examples/nextjs)                     | Next.js 16 App Router + pg |
| [`nuxt/`](./examples/nuxt)                         | Nuxt 4 + Nitro + pg        |
| [`nitro/`](./examples/nitro)                       | Nitro 3 standalone + pg    |
| [`casl-integration/`](./examples/casl-integration) | CASL rules as SQL + pg     |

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
