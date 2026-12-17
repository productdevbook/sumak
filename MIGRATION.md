# Migrating from sumak 0.2.x

This guide covers every breaking change between 0.2.x and the next major release. No version number is decided yet; "the next major" means the branch this guide ships with. Code marked **Before** is 0.2.x. Code marked **After** compiles against the next major.

Order of work that usually works: [setup](#setup), [select](#select), [write](#write), [functions](#functions), [DDL and migrations](#ddl-and-migrations), [plugins](#plugins), [types](#types). Run `tsc` after each step; most breaks are type errors with a message that names the new form.

- [Setup](#setup)
- [Select](#select)
- [Write](#write)
- [Functions](#functions)
- [DDL and migrations](#ddl-and-migrations)
- [Plugins](#plugins)
- [Types](#types)

## Setup

### The schema is `defineSchema(...)`, and `tables` is gone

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

### Dialects and their functions move to their own entry

`pgDialect`, `mysqlDialect`, `sqliteDialect` and `mssqlDialect` are no longer exported from `"sumak"`. Import them from `"sumak/pg"`, `"sumak/mysql"`, `"sumak/sqlite"` and `"sumak/mssql"`. Each of these entries also exports the SQL functions that exist on that database, so a function a database lacks is an import error, not a runtime failure.

**After**

```ts
import { sumak } from "sumak"
import { mysqlDialect } from "sumak/mysql"

const mysqlShop = sumak({ dialect: mysqlDialect(), schema })
```

### Other entries

| 0.2.x import                                                                  | Next major                                                              |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `diffSchemas`, `planMigration`, `applyMigration`, `runPlan`, `readLiveSchema` | `"sumak/migrate"`                                                       |
| `introspect`, `generateSchemaCode`, `introspectPg` and the others             | `"sumak/introspect"`                                                    |
| DDL builders (`createFunction`, `createTrigger`, `createPolicy`, `arg`, …)    | `"sumak/ddl"`                                                           |
| `db.schema`, `db.compileDDL(node)`, `db.generateDDL()`                        | `ddl(db)`, `compileDDL(db, node)`, `generateDDL(db)` from `"sumak/ddl"` |
| `defineConfig`                                                                | `"sumak/cli"`                                                           |

### Removed from the instance

- `compile(printer)` on builders and `db.printer()` are gone. `.toSQL()` is the one way to SQL.
- `ScopedSumak` is gone. `db.withSchema(name)` and `db.use(...plugins)` return a new `Sumak`.
- `new Sumak(...)` with positional arguments is gone. Use `sumak({ ... })`.
- `db.compile(node)` takes query and transaction-control nodes only. DDL nodes go through `compileDDL(db, node)`.

## Select

### Callbacks get the scope: a map of alias to row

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

### Output rows hold what you selected

The row type starts empty and holds only the selected columns. `select("id")` needs a name that is unique in scope, and `selectAll()` over colliding column names is a type error. Pick one with the callback form: `select(({ users, posts }) => ({ userId: users.id, postId: posts.id }))`.

The null-extended side of an outer join is nullable in the type: after `leftJoin("posts", ...)` the `posts` columns are `T | null`.

### Joins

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

### Conditions are methods of one `Expression`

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
// SELECT ("age" + $1) AS "next", (SELECT "id" AS "n" FROM "posts" LIMIT 1) AS "posts" FROM "users" WHERE (("age" + $2) > $3)
// params: [1,1,18]
```

### Window functions, aggregates and the old namespaces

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

### Other select changes

- `orderBy("col")` and `orderBy("col", "DESC")` still work for a column name that is unique in scope; for anything else use the callback: `orderBy(({ users }) => users.age.desc().nullsLast())`.
- `valuesClause(rows, alias)` is `db.values(alias, rows)`.
- `graphTable` and `selectFromGraph` are `db.graphTable(name)`.
- `ExplainBuilder` is `.explain()` on a builder.
- `compileQuery()` is `.toCompiled<P>()` on a builder; for a query compiled elsewhere use `db.prepared(query)` or `trx.prepared(query)` in a transaction.
- Dialect-gated forms: `FULL JOIN` on MySQL, `lock()` on SQLite and `distinctOn` outside PostgreSQL throw `UnsupportedDialectFeatureError` when compiled.

## Write

### INSERT, UPDATE, DELETE and MERGE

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

### Upsert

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

### Executing

`.many()`, `.one()`, `.first()`, `.exec()` and `.stream()` are unchanged in meaning. `db.transaction(async (trx) => ...)` gives the same typed object bound to the connection.

## Functions

### One flat export per function

Every function is exported by name from the dialect entry. Some changed shape.

<a id="function-names"></a>

| 0.2.x                                                                              | Next major                                                                        |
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

### Functions a database does not have

The old namespaces printed something for every dialect, or threw at compile time. Now a function a database lacks is not exported from its entry. For example, `arrayAgg`, `jsonAgg`, `dateTrunc` and the array functions are only in `"sumak/pg"`; `stringAgg` is in `"sumak/pg"` and `"sumak/mssql"`; `bitXor` is only in `"sumak/mysql"`. A call that reaches a dialect the type system cannot see (a generic dialect parameter) throws `UnsupportedDialectFeatureError`. `FEATURES`, `supportsFeature`, `assertFeature` and `dialectsForFeature` expose the matrix.

### Results that changed in 0.2.3

- `length(x)` counts characters on every database. MySQL prints `CHAR_LENGTH`, SQL Server `LEN` (which ignores trailing spaces).
- `stddev` and `variance` are the sample forms on every database.

### `now()` and friends

`now()` is exported by `"sumak/pg"` and `"sumak/mysql"`. On SQLite and SQL Server use `currentTimestamp()`.

## DDL and migrations

### DDL leaves the instance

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

### Columns are nullable by default

A column is nullable unless it has `.notNull()` or `.primaryKey()`. In 0.2.x `integer()` was typed `number` while its DDL had no `NOT NULL`, so the type and the database disagreed. Now `integer()` reads as `number | null` and may be left out on insert, and `NOT NULL` is printed exactly when the column is `notNull` or a primary key. `.nullable()` is removed: it is the default.

Types that were `number` for a column without `.notNull()` become `number | null`. Add `.notNull()` to the columns that are never null in the database, and the old types come back.

### `serial()` is no longer a primary key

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

### MySQL: serial type and real foreign keys

- `serial()` prints `int AUTO_INCREMENT` and `bigserial()` prints `bigint AUTO_INCREMENT`. 0.2.x printed `bigint unsigned` for both. A referencing column is a plain `integer()` or `bigint()`.
- A column-level `.references("t", "c")` now creates a named `FOREIGN KEY` (`<table>_<column>_fkey`). 0.2.x ignored it on MySQL, so a MySQL database built by sumak 0.2.x has no foreign keys and columns typed `bigint unsigned`.

What an existing MySQL database must do:

1. Run `sumak migrate plan` and read it. A `serial` column whose type differs gets a column type change, and each reference without a key gets an `ADD CONSTRAINT ... FOREIGN KEY`.
2. A type change that a foreign key blocks throws, naming the key. Existing rows must satisfy the keys the plan adds; fix orphaned rows first, or add the references later.
3. Apply with `sumak migrate up`.

### SQL Server: constraint names

Unique, check and foreign-key constraints of a column now get the names PostgreSQL gives them: `<table>_<column>_key`, `<table>_<column>_check` and `<table>_<column>_fkey`. 0.2.x let SQL Server generate a name. A database created that way has constraints with generated names, so the diff cannot find them by the new name. Rename them once (`EXEC sp_rename`) or drop and re-create them.

### Migration functions take schemas

`diffSchemas`, `planMigration` and `applyMigration` accept a `defineSchema()` value or a plain tables record on either side. `.unique()`, `.references()` and `.check()` added to an existing column are migrated on PostgreSQL, MySQL and SQL Server; SQLite still reports a warning.

**After**

```ts
import { planMigration } from "sumak/migrate"

planMigration(db, schema, schema).steps
```

### CLI schema source

The CLI wants a `defineSchema()` value or a `sumak()` instance. A plain `{ tables }` object is no longer accepted.

**Before**

```ts old
export default defineConfig({
  dialect: "pg",
  driver: () => pgDriver(pool),
  schema: () => ({ tables }),
})
```

**After**

```ts
// sumak.config.ts
import { Pool } from "pg"
import { defineConfig } from "sumak/cli"
import { pgDriver } from "sumak/drivers/pg"

import { catalog } from "./src/schema.ts"

export default defineConfig({
  dialect: "pg",
  driver: () => pgDriver(new Pool({ connectionString: process.env.DATABASE_URL })),
  schema: () => catalog,
})
```

### Objects beyond tables are typed chained calls

Enums, views, functions, triggers, RLS and policies are written as chained calls on the schema (`.views(...)`, `.functions(...)`, `.triggers(...)`, `.rls(...)`, `.policies(...)`). A view's rows and a function's arguments are typed, and a function is called as `db.fn.<key>(args)`. See [Schema as code](./README.md#schema-as-code). The key form of `defineSchema` (`views`, `functions`, `triggers`, `rls`, `policies` as keys holding DDL nodes) is still accepted, but the chained calls are the typed form; `enums` stays a key.

## Plugins

### Plugin names are validated

A plugin that names a table the schema does not have throws when the instance is created (and in `db.use()`):

```text
Plugin "soft-delete" names the table "user", which is not in the schema. Tables: [users, posts].
```

A typo that used to make a plugin silently do nothing is now an error at start-up. Fix the name.

### Plugins that used the old forms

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

### Views and row scoping

Selecting from or joining a `defineSchema` view whose query reads a table that `multiTenant` or `caslAuthz` scopes now throws `RowScopeError` at compile time. The database runs a view without the plugin, so the view would return every tenant's rows. Either list the view in `tables` (it needs the tenant column), or name it in the plugin option `unscopedViews: ["..."]`. See [Views and row scoping](./README.md#views-and-row-scoping).

## Types

- `.nullable()` on a column is removed: columns are nullable unless `.notNull()` or `.primaryKey()` (see [Columns are nullable by default](#columns-are-nullable-by-default)).
- `.defaultTo(v)` makes a column optional on insert. `generatedAlwaysAs` removes the column from insert and update.
- `Dialect<D>` and `Supports<D, F>` carry the dialect in the type of `Sumak<S, D>`. Code that is generic over the dialect still compiles; a method a dialect lacks has a `this` parameter whose error message reads, for example, `RETURNING is not available on mysql`.
- `InferSelectModel<T>`, `InferInsertModel<T>` and `InferUpdateModel<T>` are unchanged. A table of a schema is `InferSelectModel<typeof schema.tables.users>`.
- `setUnsafeWarnHandler` reports `sql.unsafe()` with `kind: "sql.unsafe"` (was `"unsafeRawExpr"`).
- The untyped AST factories (`col`, `lit`, `eq`, `and` as node builders, …) are no longer public. Build expressions with the methods above, `sql` and `expr(value)`; `.node` of an expression is its AST node where an API takes a node (for example `createTable` column defaults: `c.defaultTo(sql.lit(true).node)`).
