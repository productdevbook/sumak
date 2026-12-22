# Getting started

```sh
npm install sumak
```

The supported runtimes and databases are in the [README](../README.md#requirements).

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

`.toSQL()` returns `{ sql, params }`; values are always bound as parameters. To run a query, give `sumak()` a `driver` and end the chain with `.many()`, `.one()`, `.first()` or `.exec()` (see [Executing Queries](./drivers.md#executing-queries-driver)):

```ts norun
const adults = await db
  .selectFrom("users")
  .select("id", "name")
  .where(({ users }) => users.age.gte(18))
  .many()
// adults: { id: number; name: string }[]
```

The examples of the other pages use the schema above, the PostgreSQL dialect, and `db` as defined here, unless a page says otherwise.

### Options of `sumak()`

`sumak()` throws `InvalidConfigError` for a key it does not know, with the nearest known one when there is one: `unknown option "optimise" (did you mean "optimize"?)`.

| Option          | Default                                            | What it does                                                                                                                                                         |
| --------------- | -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dialect`       | none                                               | Required. `pgDialect()`, `mysqlDialect()`, `sqliteDialect()` or `mssqlDialect()`; each takes the server version (see [Dialects](./dialects.md#dialects)).            |
| `schema`        | none                                               | Required. The `defineSchema()` value.                                                                                                                                |
| `plugins`       | `[]`                                               | Plugins, applied in order.                                                                                                                                           |
| `hooks`         | none                                               | Lifecycle hooks registered at construction; `db.hook()` adds more later.                                                                                             |
| `driver`        | none                                               | Runs what you build: `.many()`, `.exec()`, `.stream()`, `db.transaction()`, `db.batch()` and the rest of [Executing Queries](./drivers.md#executing-queries-driver). |
| `defaults`      | none                                               | `{ timeoutMs }`: a time limit for every statement without one of its own (see [Time limits and cancelling](./running-queries.md#time-limits-and-cancelling)).        |
| `errors`        | see [Database errors](./errors.md#database-errors) | `{ params, wrapDriverErrors, callSite }`: what a `DbError` carries.                                                                                                  |
| `onQuery`       | none                                               | Called around every driver call with a `QueryEvent` (see [Query events](./observability.md#query-events)). An error it throws never reaches the query.               |
| `onQueryError`  | `console.error`                                    | `(error, event) => void` for an error of a listener or a `log` function. The default prints once per listener.                                                       |
| `log`           | `false`                                            | `true`, `"errors"` or a function (see [Logging](./observability.md#logging-and-sensitive-columns)).                                                                  |
| `sqlComments`   | `false`                                            | Sends `/* label=... */` before a labelled statement (see [Labels](./observability.md#labels)).                                                                       |
| `inList`        | `"values"`                                         | `"array"` binds an `in([...])` list as one array on PostgreSQL (see [Range and lists](./where.md#range-and-lists)).                                                  |
| `normalize`     | `true`                                             | Exact normalisation of the final statement; `false` skips it, an object picks passes.                                                                                |
| `optimize`      | none                                               | `{ rules, maxIterations? }`: rewrite rules run before the plugins. No rule runs by default.                                                                          |
| `maxParameters` | the database's limit, or the driver's when lower   | The most values one statement may bind; see [Limits](./running-queries.md#limits).                                                                                   |
