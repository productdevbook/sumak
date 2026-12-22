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

## Install

```sh
npm install sumak
```

## Requirements

|            | Minimum | Tested                               |
| ---------- | ------- | ------------------------------------ |
| Node       | 24      | 24.0.0, the latest 24, 26            |
| Bun        | 1.3.0   | 1.3.0 and the latest                 |
| Deno       | 2.0.0   | 2.0.0 and the latest                 |
| TypeScript | 5.9     | 5.9 and 7                            |
| PostgreSQL | 15      | 15 to 19                             |
| MySQL      | 8.4     | 8.4, 9.7                             |
| MariaDB    | 10.11   | 10.11, 11.4, 11.8, 12.3              |
| SQLite     | 3.45    | 3.45.0 and the one in better-sqlite3 |
| SQL Server | 2019    | 2019, 2022, 2025                     |

Cloudflare Workers: supported, no compatibility flag.

A driver can need a newer version of its client or runtime, see [the driver table](./docs/drivers.md). [SQL files](./docs/sql-files.md) need TypeScript 7.1 unless a command writes their types, and Node 24.10 for SQLite.

The package is ESM only. `require("sumak")` works too, because every supported Node version loads ESM from `require`. The TypeScript source and its maps are in the package, so "go to definition" opens the `.ts` file. [SECURITY.md](./SECURITY.md) says how to report a vulnerability and [CONTRIBUTING.md](./CONTRIBUTING.md) how to work on sumak.

## Quick Start

In an empty directory:

```sh
npm install sumak better-sqlite3
```

Save this as `quickstart.ts` and run `node quickstart.ts`. There is no build and no code generation: the types come from the schema.

```ts quickstart
import Database from "better-sqlite3"
import { defineSchema, integer, serial, sumak, text } from "sumak"
import { betterSqlite3Driver } from "sumak/drivers/better-sqlite3"
import { applyMigration } from "sumak/migrate"
import { sqliteDialect } from "sumak/sqlite"

const schema = defineSchema({
  tables: { users: { id: serial().primaryKey(), name: text().notNull(), age: integer() } },
})
const driver = betterSqlite3Driver(new Database(":memory:"))
const db = sumak({ dialect: sqliteDialect(), schema, driver })

await applyMigration(db, {}, schema)
await db.insertInto("users").values({ name: "Ada", age: 36 }).exec()
await db.insertInto("users").values({ name: "Tim", age: 9 }).exec()

const adults = await db
  .selectFrom("users")
  .select("id", "name")
  .where(({ users }) => users.age.gte(18))
  .many()
console.log(adults)
// [ { id: 1, name: 'Ada' } ]
```

## See the SQL

`.toSQL()` in place of `.many()` returns the statement and does not run it. Values are always parameters:

<!-- docs:use getting-started#instances -->

```ts
db.selectFrom("users")
  .select("id", "name")
  .where(({ users }) => users.age.gte(18))
  .toSQL()
// SQLite: SELECT "id", "name" FROM "users" WHERE ("age" >= ?)
// params: [18]
// PostgreSQL: SELECT "id", "name" FROM "users" WHERE ("age" >= $1)
// params: [18]
// MySQL: SELECT `id`, `name` FROM `users` WHERE (`age` >= ?)
// params: [18]
// SQL Server: SELECT [id], [name] FROM [users] WHERE ([age] >= @p0)
// params: [18]
```

[Getting started](./docs/getting-started.md) goes on from here.

<a id="table-of-contents"></a>

## Documentation

The pages are in [`docs/`](./docs/index.md).

> [!NOTE]
> Coming from sumak 0.8? In 0.9 the config of the CLI takes the `sumak()` instance of the app, and a script that applies statements which lose data passes `--yes`; the supported versions of the database clients are peer dependencies. See [MIGRATION.md](./MIGRATION.md#08-to-09); it also has the guides [from 0.7](./MIGRATION.md#07-to-08), [from 0.6](./MIGRATION.md#06-to-07), [from 0.5](./MIGRATION.md#05-to-06), [from 0.4](./MIGRATION.md#04-to-05), [from 0.3](./MIGRATION.md#03-to-04) and [from 0.2](./MIGRATION.md#02-to-03), with every breaking change before and after. For 0.3, 1.0 comes with [a codemod](./MIGRATION.md#from-03-with-the-codemod).

**Start**

- [Getting started](./docs/getting-started.md): <a id="options-of-sumak"></a>[Options of `sumak()`](./docs/getting-started.md#options-of-sumak)
- <a id="schema"></a>[Schema](./docs/schema.md): <a id="columns"></a>[Columns](./docs/schema.md#columns), <a id="column-names"></a>[Column names](./docs/schema.md#column-names), <a id="custom-column-types-and-type"></a>[Custom column types and `$type`](./docs/schema.md#custom-column-types-and-type), <a id="identity-columns"></a>[Identity columns](./docs/schema.md#identity-columns), <a id="application-side-defaults"></a>[Application-side defaults](./docs/schema.md#application-side-defaults), <a id="a-timestamp-the-database-updates"></a>[A timestamp the database updates](./docs/schema.md#a-timestamp-the-database-updates), <a id="keys-checked-at-commit"></a>[Keys checked at commit](./docs/schema.md#keys-checked-at-commit), <a id="collation"></a>[Collation](./docs/schema.md#collation), <a id="computed-fields"></a>[Computed fields](./docs/schema.md#computed-fields), <a id="partitioned-tables"></a>[Partitioned tables](./docs/schema.md#partitioned-tables), <a id="enumerated-text-columns"></a>[Enumerated text columns](./docs/schema.md#enumerated-text-columns), <a id="row-types-inferselectmodel-etc"></a>[Row types (`InferSelectModel`, etc.)](./docs/schema.md#row-types-inferselectmodel-etc), <a id="validators-from-the-schema"></a>[Validators from the schema](./docs/schema.md#validators-from-the-schema), <a id="enums-views-functions"></a>[Enums, views, functions](./docs/schema.md#enums-views-functions)
- <a id="dialects"></a>[Dialects](./docs/dialects.md): <a id="what-a-dialect-does-not-support"></a>[What a dialect does not support](./docs/dialects.md#what-a-dialect-does-not-support), <a id="versions-and-mariadb"></a>[Versions and MariaDB](./docs/dialects.md#versions-and-mariadb), <a id="how-a-dialect-prints"></a>[How a dialect prints](./docs/dialects.md#how-a-dialect-prints), <a id="where-the-functions-exist"></a>[Where the functions exist](./docs/dialects.md#where-the-functions-exist)
- [Playground](./docs/playground.md)
- [Coming from Drizzle](./docs/coming-from-drizzle.md)
- [Coming from Kysely](./docs/coming-from-kysely.md)
- [What sumak does not do](./docs/what-sumak-does-not-do.md)

**Recipes**

- [Data types per dialect](./docs/data-types.md): <a id="column-codecs"></a>[Column codecs](./docs/data-types.md#column-codecs), <a id="postgresql-column-types"></a>[PostgreSQL column types](./docs/data-types.md#postgresql-column-types), <a id="mysql-sqlite-and-sql-server-types"></a>[MySQL, SQLite and SQL Server types](./docs/data-types.md#mysql-sqlite-and-sql-server-types)
- <a id="relations"></a>[Relations](./docs/relations.md): <a id="filter-count-and-order-by-a-relation"></a>[Filter, count and order by a relation](./docs/relations.md#filter-count-and-order-by-a-relation), <a id="nested-rows-by-hand"></a>[Nested rows by hand](./docs/relations.md#nested-rows-by-hand)
- <a id="conditional--dynamic-queries"></a>[Dynamic filters](./docs/dynamic-filters.md): <a id="if--conditional-clause"></a>[`$if()` — conditional clause](./docs/dynamic-filters.md#if--conditional-clause), <a id="call--reusable-query-fragments"></a>[`$call()` — reusable query fragments](./docs/dynamic-filters.md#call--reusable-query-fragments), <a id="clear--reset-clauses"></a>[`clear*()` — reset clauses](./docs/dynamic-filters.md#clear--reset-clauses)
- <a id="compiled-queries"></a>[Build once, execute many times](./docs/compiled-queries.md): <a id="tocompiled"></a>[`.toCompiled()`](./docs/compiled-queries.md#tocompiled), <a id="inside-a-transaction"></a>[Inside a transaction](./docs/compiled-queries.md#inside-a-transaction)
- <a id="testing"></a>[Testing](./docs/testing.md): <a id="checking-a-driver"></a>[Checking a driver](./docs/testing.md#checking-a-driver)

**Queries**

- <a id="select"></a>[SELECT](./docs/select.md): <a id="the-scope"></a>[The scope](./docs/select.md#the-scope), <a id="where-and-having"></a>[WHERE and HAVING](./docs/select.md#where-and-having), <a id="group-by-order-by"></a>[GROUP BY, ORDER BY](./docs/select.md#group-by-order-by), <a id="distinct-on-and-ties"></a>[DISTINCT ON and ties](./docs/select.md#distinct-on-and-ties), <a id="counting"></a>[Counting](./docs/select.md#counting), <a id="rollup-cube-and-grouping-sets"></a>[ROLLUP, CUBE and GROUPING SETS](./docs/select.md#rollup-cube-and-grouping-sets), <a id="index-hints-and-samples"></a>[Index hints and samples](./docs/select.md#index-hints-and-samples)
- <a id="where-conditions"></a>[WHERE](./docs/where.md): <a id="comparisons"></a>[Comparisons](./docs/where.md#comparisons), <a id="pattern-matching"></a>[Pattern matching](./docs/where.md#pattern-matching), <a id="range-and-lists"></a>[Range and lists](./docs/where.md#range-and-lists), <a id="rows-of-values"></a>[Rows of values](./docs/where.md#rows-of-values), <a id="equality-on-several-columns"></a>[Equality on several columns](./docs/where.md#equality-on-several-columns), <a id="null-checks"></a>[Null checks](./docs/where.md#null-checks), <a id="null-safe-comparison"></a>[Null-safe comparison](./docs/where.md#null-safe-comparison), <a id="logical-combinators"></a>[Logical combinators](./docs/where.md#logical-combinators), <a id="column-to-column"></a>[Column to column](./docs/where.md#column-to-column)
- <a id="joins"></a>[Joins](./docs/joins.md): <a id="lateral-joins"></a>[Lateral joins](./docs/joins.md#lateral-joins), <a id="table-functions"></a>[Table functions](./docs/joins.md#table-functions)
- <a id="expressions"></a>[Expressions](./docs/expressions.md): <a id="computed-columns-and-arithmetic"></a>[Computed columns and arithmetic](./docs/expressions.md#computed-columns-and-arithmetic), <a id="case--when"></a>[CASE / WHEN](./docs/expressions.md#case--when), <a id="json"></a>[JSON](./docs/expressions.md#json), <a id="arrays-postgresql"></a>[Arrays (PostgreSQL)](./docs/expressions.md#arrays-postgresql)
- <a id="functions"></a>[Functions](./docs/functions.md): <a id="aggregates"></a>[Aggregates](./docs/functions.md#aggregates), <a id="window-functions"></a>[Window functions](./docs/functions.md#window-functions), <a id="string"></a>[String](./docs/functions.md#string), <a id="numeric"></a>[Numeric](./docs/functions.md#numeric), <a id="conditional"></a>[Conditional](./docs/functions.md#conditional), <a id="date-and-time"></a>[Date and time](./docs/functions.md#date-and-time), <a id="your-own-function-call"></a>[Your own function call](./docs/functions.md#your-own-function-call)
- [Subqueries, set operations, CTEs](./docs/subqueries.md): <a id="subqueries"></a>[Subqueries](./docs/subqueries.md#subqueries), <a id="exists--not-exists"></a>[EXISTS / NOT EXISTS](./docs/subqueries.md#exists--not-exists), <a id="in-subquery"></a>[IN subquery](./docs/subqueries.md#in-subquery), <a id="scalar-subquery"></a>[Scalar subquery](./docs/subqueries.md#scalar-subquery), <a id="derived-tables-subquery-in-from"></a>[Derived tables (subquery in FROM)](./docs/subqueries.md#derived-tables-subquery-in-from), <a id="set-operations"></a>[Set Operations](./docs/subqueries.md#set-operations), <a id="ctes-with"></a>[CTEs (WITH)](./docs/subqueries.md#ctes-with)
- [Writing data](./docs/writing.md): <a id="insert"></a>[INSERT](./docs/writing.md#insert), <a id="update"></a>[UPDATE](./docs/writing.md#update), <a id="update--from"></a>[UPDATE ... FROM](./docs/writing.md#update--from), <a id="delete"></a>[DELETE](./docs/writing.md#delete), <a id="on-conflict--upsert"></a>[ON CONFLICT / Upsert](./docs/writing.md#on-conflict--upsert), <a id="merge-sql2003"></a>[MERGE (SQL:2003)](./docs/writing.md#merge-sql2003)
- <a id="pagination"></a>[Pagination](./docs/pagination.md): <a id="by-page-number"></a>[By page number](./docs/pagination.md#by-page-number), <a id="by-cursor"></a>[By cursor](./docs/pagination.md#by-cursor), <a id="by-key-values"></a>[By key values](./docs/pagination.md#by-key-values)
- [Row locking and EXPLAIN](./docs/locking-and-explain.md): <a id="row-locking"></a>[Row Locking](./docs/locking-and-explain.md#row-locking), <a id="explain"></a>[EXPLAIN](./docs/locking-and-explain.md#explain)
- <a id="raw-sql"></a>[Raw SQL](./docs/raw-sql.md): <a id="sql-tagged-template"></a>[`sql` tagged template](./docs/raw-sql.md#sql-tagged-template), <a id="a-whole-statement-dbraw"></a>[A whole statement: `db.raw`](./docs/raw-sql.md#a-whole-statement-dbraw), <a id="parameters"></a>[Parameters](./docs/raw-sql.md#parameters), <a id="reading-the-sql"></a>[Reading the SQL](./docs/raw-sql.md#reading-the-sql), <a id="sqlunsafe-and-unsafesqlfn-escape-hatches"></a>[`sql.unsafe()` and `unsafeSqlFn()` escape hatches](./docs/raw-sql.md#sqlunsafe-and-unsafesqlfn-escape-hatches)
- <a id="sql-files"></a>[SQL files](./docs/sql-files.md): <a id="types-of-columns-and-parameters"></a>[Types of columns and parameters](./docs/sql-files.md#types-of-columns-and-parameters), <a id="sqlite"></a>[SQLite](./docs/sql-files.md#sqlite), <a id="mysql-mariadb-and-sql-server"></a>[MySQL, MariaDB and SQL Server](./docs/sql-files.md#mysql-mariadb-and-sql-server), <a id="running-sql-files"></a>[Running SQL files](./docs/sql-files.md#running-sql-files), <a id="building-with-tsc"></a>[Building with tsc](./docs/sql-files.md#building-with-tsc), <a id="below-typescript-71"></a>[Below TypeScript 7.1](./docs/sql-files.md#below-typescript-71), <a id="a-schema-written-in-sql"></a>[A schema written in SQL](./docs/sql-files.md#a-schema-written-in-sql), <a id="sql-files-and-plugins"></a>[SQL files and plugins](./docs/sql-files.md#sql-files-and-plugins)
- <a id="full-text-search"></a>[Full-text search](./docs/full-text-search.md): [SQLite](./docs/full-text-search.md#sqlite), <a id="similar-text-pg_trgm"></a>[Similar text (pg_trgm)](./docs/full-text-search.md#similar-text-pg_trgm)
- <a id="ranges"></a>[Ranges](./docs/ranges.md)
- <a id="postgis"></a>[PostGIS](./docs/postgis.md)
- <a id="temporal-tables-sql2011"></a>[Temporal tables](./docs/temporal-tables.md)

**Running queries**

- <a id="executing-queries-driver"></a>[Drivers](./docs/drivers.md): <a id="drivers"></a>[Drivers](./docs/drivers.md#drivers), <a id="driver-options"></a>[Driver options](./docs/drivers.md#driver-options), <a id="postgresjs"></a>[postgres.js](./docs/drivers.md#postgresjs), <a id="neon-over-http"></a>[Neon over HTTP](./docs/drivers.md#neon-over-http), <a id="rds-data-api"></a>[RDS Data API](./docs/drivers.md#rds-data-api), <a id="pglite"></a>[PGlite](./docs/drivers.md#pglite), <a id="sqlite-in-node-and-bun"></a>[SQLite in Node and Bun](./docs/drivers.md#sqlite-in-node-and-bun), <a id="bunsql"></a>[Bun.SQL](./docs/drivers.md#bunsql), <a id="cloudflare-d1"></a>[Cloudflare D1](./docs/drivers.md#cloudflare-d1), <a id="libsql-and-turso"></a>[libSQL and Turso](./docs/drivers.md#libsql-and-turso), <a id="writing-a-driver"></a>[Writing a driver](./docs/drivers.md#writing-a-driver)
- [Running queries](./docs/running-queries.md): <a id="execute-methods"></a>[Execute methods](./docs/running-queries.md#execute-methods), <a id="checking-rows"></a>[Checking rows](./docs/running-queries.md#checking-rows), <a id="streaming-rows"></a>[Streaming rows](./docs/running-queries.md#streaming-rows), <a id="time-limits-and-cancelling"></a>[Time limits and cancelling](./docs/running-queries.md#time-limits-and-cancelling), <a id="many-statements-in-one-call"></a>[Many statements in one call](./docs/running-queries.md#many-statements-in-one-call), <a id="many-rows"></a>[Many rows](./docs/running-queries.md#many-rows), <a id="rows-from-a-stream"></a>[Rows from a stream](./docs/running-queries.md#rows-from-a-stream), <a id="read-replicas"></a>[Read replicas](./docs/running-queries.md#read-replicas), <a id="listening-to-a-channel"></a>[Listening to a channel](./docs/running-queries.md#listening-to-a-channel), <a id="closing"></a>[Closing](./docs/running-queries.md#closing), <a id="limits"></a>[Limits](./docs/running-queries.md#limits)
- <a id="transactions"></a>[Transactions](./docs/transactions.md): <a id="dbtransaction--scoped-execution-needs-a-driver"></a>[`db.transaction()` — scoped execution (needs a driver)](./docs/transactions.md#dbtransaction--scoped-execution-needs-a-driver), <a id="retry"></a>[Retry](./docs/transactions.md#retry), <a id="after-the-outcome"></a>[After the outcome](./docs/transactions.md#after-the-outcome), <a id="a-transaction-you-end-yourself"></a>[A transaction you end yourself](./docs/transactions.md#a-transaction-you-end-yourself), <a id="session-settings-for-row-level-security"></a>[Session settings for row level security](./docs/transactions.md#session-settings-for-row-level-security), <a id="lower-level-tcl-builders"></a>[Lower-level TCL builders](./docs/transactions.md#lower-level-tcl-builders), <a id="dialect-specific-options"></a>[Dialect-specific options](./docs/transactions.md#dialect-specific-options), <a id="dialect-differences"></a>[Dialect differences](./docs/transactions.md#dialect-differences)
- [Query events and logging](./docs/observability.md): <a id="query-events"></a>[Query events](./docs/observability.md#query-events), <a id="labels"></a>[Labels](./docs/observability.md#labels), <a id="logging-and-sensitive-columns"></a>[Logging and sensitive columns](./docs/observability.md#logging-and-sensitive-columns), <a id="opentelemetry"></a>[OpenTelemetry](./docs/observability.md#opentelemetry)
- [Errors](./docs/errors.md): <a id="error-model"></a>[Error model](./docs/errors.md#error-model), <a id="database-errors"></a>[Database errors](./docs/errors.md#database-errors)
- [Runtime guarantees](./docs/runtime-guarantees.md)

**Plugins and hooks**

- <a id="plugins"></a>[Plugins](./docs/plugins.md): <a id="withschema"></a>[withSchema](./docs/plugins.md#withschema), <a id="softdelete"></a>[softDelete](./docs/plugins.md#softdelete), <a id="explicit-soft-delete--restore"></a>[Explicit soft delete / restore](./docs/plugins.md#explicit-soft-delete--restore), <a id="bypass-with-includedeleted--onlydeleted"></a>[Bypass with `.includeDeleted()` / `.onlyDeleted()`](./docs/plugins.md#bypass-with-includedeleted--onlydeleted), <a id="column-name-and-boolean-flag"></a>[Column name and boolean flag](./docs/plugins.md#column-name-and-boolean-flag), <a id="caveats"></a>[Caveats](./docs/plugins.md#caveats), <a id="audit"></a>[audit](./docs/plugins.md#audit), <a id="querylimit"></a>[queryLimit](./docs/plugins.md#querylimit), <a id="optimisticlock"></a>[optimisticLock](./docs/plugins.md#optimisticlock), <a id="datamasking"></a>[dataMasking](./docs/plugins.md#datamasking), <a id="other-plugins"></a>[Other plugins](./docs/plugins.md#other-plugins), <a id="combining-plugins"></a>[Combining plugins](./docs/plugins.md#combining-plugins), <a id="request-context"></a>[Request context](./docs/plugins.md#request-context)
- <a id="multitenant"></a>[Row scoping by tenant](./docs/multi-tenant.md): <a id="views-and-row-scoping"></a>[Views and row scoping](./docs/multi-tenant.md#views-and-row-scoping)
- [CASL](./docs/casl.md): <a id="subjecttype-casl--authorization"></a>[subjectType (CASL / authorization)](./docs/casl.md#subjecttype-casl--authorization), <a id="caslauthz-casl-rules--ast-where-injection"></a>[caslAuthz (CASL rules → AST WHERE injection)](./docs/casl.md#caslauthz-casl-rules--ast-where-injection), <a id="without-the-plugin--utility-path"></a>[Without the plugin — utility path](./docs/casl.md#without-the-plugin--utility-path), <a id="ordering-with-multitenant"></a>[Ordering with `multiTenant`](./docs/casl.md#ordering-with-multitenant)
- <a id="hooks"></a>[Hooks](./docs/hooks.md)
- <a id="query-optimization"></a>[Query optimization](./docs/optimization.md): <a id="normalization-nbe"></a>[Normalization (NbE)](./docs/optimization.md#normalization-nbe), <a id="rewrite-rules"></a>[Rewrite rules](./docs/optimization.md#rewrite-rules)

**Schema and migrations**

- <a id="schema-as-code"></a>[Schema as code](./docs/schema-as-code.md): <a id="keys"></a>[Keys](./docs/schema-as-code.md#keys), <a id="indexes-on-a-materialized-view"></a>[Indexes on a materialized view](./docs/schema-as-code.md#indexes-on-a-materialized-view), <a id="what-a-diff-does"></a>[What a diff does](./docs/schema-as-code.md#what-a-diff-does), <a id="raw-sql-entries"></a>[Raw SQL entries](./docs/schema-as-code.md#raw-sql-entries), <a id="what-allowdestructive-gates"></a>[What `allowDestructive` gates](./docs/schema-as-code.md#what-allowdestructive-gates), <a id="other-dialects"></a>[Other dialects](./docs/schema-as-code.md#other-dialects)
- <a id="schema-builder-ddl"></a>[Schema builder (DDL)](./docs/ddl.md): <a id="create-table"></a>[CREATE TABLE](./docs/ddl.md#create-table), <a id="alter-table"></a>[ALTER TABLE](./docs/ddl.md#alter-table), <a id="create-index"></a>[CREATE INDEX](./docs/ddl.md#create-index), <a id="create-view-and-drop"></a>[CREATE VIEW and DROP](./docs/ddl.md#create-view-and-drop), [Sequences](./docs/ddl.md#sequences), <a id="generate-from-the-schema"></a>[Generate from the schema](./docs/ddl.md#generate-from-the-schema)
- <a id="functions-and-triggers"></a>[Functions and triggers](./docs/database-functions.md)
- <a id="migrations"></a>[Migrations](./docs/migrations.md): <a id="plan-and-apply"></a>[Plan and apply](./docs/migrations.md#plan-and-apply), <a id="locks"></a>[Locks](./docs/migrations.md#locks), <a id="column-defaults"></a>[Column defaults](./docs/migrations.md#column-defaults), <a id="destructive-change-guard"></a>[Destructive-change guard](./docs/migrations.md#destructive-change-guard), <a id="renames-and-backfill"></a>[Renames and backfill](./docs/migrations.md#renames-and-backfill), <a id="rows-that-forbid-a-step"></a>[Rows that forbid a step](./docs/migrations.md#rows-that-forbid-a-step), <a id="steps-that-block-or-lose-data-lintplan"></a>[Steps that block or lose data: `lintPlan()`](./docs/migrations.md#steps-that-block-or-lose-data-lintplan), <a id="constraints-without-a-long-lock-safe"></a>[Constraints without a long lock: `safe`](./docs/migrations.md#constraints-without-a-long-lock-safe), <a id="concurrent-indexes"></a>[Concurrent indexes](./docs/migrations.md#concurrent-indexes), <a id="comparing-with-a-stored-schema"></a>[Comparing with a stored schema](./docs/migrations.md#comparing-with-a-stored-schema), <a id="sqlite-table-rebuilds"></a>[SQLite table rebuilds](./docs/migrations.md#sqlite-table-rebuilds), <a id="ordering"></a>[Ordering](./docs/migrations.md#ordering), <a id="namespaces-and-sequences"></a>[Namespaces and sequences](./docs/migrations.md#namespaces-and-sequences), <a id="roles-and-grants"></a>[Roles and grants](./docs/migrations.md#roles-and-grants), <a id="tables-in-another-database"></a>[Tables in another database](./docs/migrations.md#tables-in-another-database), <a id="foreign-keys-mysql-types-and-existing-databases"></a>[Foreign keys, MySQL types and existing databases](./docs/migrations.md#foreign-keys-mysql-types-and-existing-databases)
- <a id="migration-files"></a>[Migration files](./docs/migration-files.md): <a id="applying-the-files"></a>[Applying the files](./docs/migration-files.md#applying-the-files), <a id="headers-of-a-file"></a>[Headers of a file](./docs/migration-files.md#headers-of-a-file), <a id="checking-files-in-ci"></a>[Checking files in CI](./docs/migration-files.md#checking-files-in-ci), <a id="a-database-that-has-its-tables-already"></a>[A database that has its tables already](./docs/migration-files.md#a-database-that-has-its-tables-already), <a id="squashing-old-files"></a>[Squashing old files](./docs/migration-files.md#squashing-old-files)
- <a id="cli"></a>[CLI](./docs/cli.md): <a id="starting-a-project-init"></a>[Starting a project: `init`](./docs/cli.md#starting-a-project-init), <a id="when-something-is-wrong-doctor"></a>[When something is wrong: `doctor`](./docs/cli.md#when-something-is-wrong-doctor), <a id="several-databases---env"></a>[Several databases: `--env`](./docs/cli.md#several-databases---env), <a id="drivers-without-transactions"></a>[Drivers without transactions](./docs/cli.md#drivers-without-transactions), <a id="without-files-push-and-plan"></a>[Without files: `push` and `plan`](./docs/cli.md#without-files-push-and-plan), <a id="renames"></a>[Renames](./docs/cli.md#renames), <a id="options-and-flags"></a>[Options and flags](./docs/cli.md#options-and-flags), <a id="applying-the-files-from-a-program"></a>[Applying the files from a program](./docs/cli.md#applying-the-files-from-a-program), <a id="reading-the-live-schema-from-code"></a>[Reading the live schema from code](./docs/cli.md#reading-the-live-schema-from-code)
- <a id="introspection"></a>[Introspection](./docs/introspection.md): <a id="whats-recovered"></a>[What's recovered](./docs/introspection.md#whats-recovered), <a id="choosing-what-is-read"></a>[Choosing what is read](./docs/introspection.md#choosing-what-is-read), <a id="what-generateschemacode-emits"></a>[What `generateSchemaCode` emits](./docs/introspection.md#what-generateschemacode-emits), <a id="enums-views-functions-triggers-rls-and-policies-postgresql"></a>[Enums, views, functions, triggers, RLS and policies (PostgreSQL)](./docs/introspection.md#enums-views-functions-triggers-rls-and-policies-postgresql)

**Reference**

- [Dialect matrix](./docs/dialect-matrix.md)
- [Import map](./docs/import-map.md)
- <a id="architecture"></a>[Architecture](./docs/architecture.md): <a id="why-ast-first"></a>[Why AST-first?](./docs/architecture.md#why-ast-first), <a id="key-design-decisions"></a>[Key design decisions](./docs/architecture.md#key-design-decisions), <a id="kept-statement-texts"></a>[Kept statement texts](./docs/architecture.md#kept-statement-texts), <a id="frozen-nodes"></a>[Frozen nodes](./docs/architecture.md#frozen-nodes)
- [Rules for assistants](./docs/rules-for-assistants.md)

## Benchmarks

The workflow [`bench.yml`](https://github.com/productdevbook/sumak/actions/workflows/bench.yml) measures sumak against the installed kysely and drizzle-orm: building and printing 48 statements, reusing a compiled one, whole calls that return rows, the first 100 calls, the cold start and the bundle size. The current table is in the summary of its latest run and in the artifact `bench-results`. [`bench/README.md`](./bench/README.md) says how to read it and how to run it locally:

```bash
bun run build && node bench/measure.ts
```

Prisma is intentionally excluded — it is a code-gen + engine layer, not a pure query builder, so a compile-time comparison would be a category error.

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

## Acknowledgments

sumak wouldn't exist without the incredible work of these projects:

- **[Kysely](https://github.com/kysely-org/kysely)** — Pioneered the AST-first approach for TypeScript query builders. The immutable builder design and visitor-based printer architecture are directly inspired by Kysely.
- **[Drizzle ORM](https://github.com/drizzle-team/drizzle-orm)** — Proved that schema-as-code (no codegen) is the right developer experience. The column builder pattern in sumak follows Drizzle's lead.
- **[JOOQ](https://github.com/jOOQ/jOOQ)** — The original AST-first SQL builder (Java). Showed that a clean AST layer makes multi-dialect support elegant.
- **[SQLAlchemy](https://github.com/sqlalchemy/sqlalchemy)** — Demonstrated that separating the expression layer from the ORM layer gives maximum flexibility.

## License

[MIT](./LICENSE)
