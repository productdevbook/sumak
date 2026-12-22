# Dialects

<!-- docs:use getting-started#instances -->

The examples use the schema and `db` of [Getting started](./getting-started.md#quick-start).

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

Each dialect, and the SQL functions that exist on it, is imported from its own entry (`sumak/pg`, `sumak/mysql`, `sumak/sqlite`, `sumak/mssql`), so a bundle holds only the dialect it uses. The examples of the other pages that print another database's SQL use `mysqlDb`, `sqliteDb` and `mssqlDb` as defined here.

## What a dialect does not support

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

## Versions and MariaDB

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

`flavor: "mariadb"` makes the MySQL dialect print what MariaDB runs: `RETURNING` on `INSERT` and `DELETE` (on `UPDATE` from 13.0), `LOCK IN SHARE MODE` for a shared lock, a `VALUES` table without `ROW`, and [sequences](./ddl.md#sequences). What MariaDB lacks (`CAST(… AS JSON)`, `ANY_VALUE`, `LATERAL`, `GROUPING()`, `REGEXP_LIKE`, `EXPLAIN ANALYZE`) throws. MariaDB cuts the result of an aggregate at `max_allowed_packet` without an error, so a statement with `jsonAgg`, `stringAgg` or nested rows also selects that limit as `sumak_packet`, and a result that reached it throws `ResultDecodeError`. sumak takes the column out of the rows; code that runs the text of `.toSQL()` itself sees it and gets no check. A MariaDB `RETURNING` runs through the `sumak/drivers/mysql2` driver, `.one()` and `.many()` included.

`db.dialect.capabilities` is a frozen record of the limits and forms of the database (`maxParameters`, `maxIdentifierLength`, `maxRowsPerValues`, `nativeBoolean`, `returning`, `upsert`, `transactionalDdl`, ...). sumak checks the parameter, row and name limits in it when a statement is compiled (see [Limits](./running-queries.md#limits)).

```ts
db.dialect.capabilities.maxParameters // 65535 on PostgreSQL and MySQL, 32766 on SQLite, 2098 on SQL Server
db.dialect.capabilities.nativeBoolean // true on PostgreSQL only
```

## How a dialect prints

The same query is not printed the same everywhere; each printer follows what its parser accepts.

- **String literals.** A backslash is doubled only on MySQL, where it is an escape character. PostgreSQL, SQLite and SQL Server keep it as written. SQL Server literals carry `N`, so non-ASCII text survives. A NUL character throws.
- **Names.** A NUL character in a table, column or alias name throws `UnsafeInputError` on every dialect. A character above U+FFFF (an emoji) throws on MySQL and MariaDB, which do not accept one in a name.
- **`sql_mode` on MySQL and MariaDB.** sumak prints for the default `sql_mode` and does not read or set the mode of your connection. Two modes are not supported:
  - `NO_BACKSLASH_ESCAPES`: a backslash is then an ordinary character, so the doubled backslash of a literal sumak prints is stored as two. `mysql2` writes the parameters into the SQL text itself: from 3.25 it escapes them for the mode of the session, and an older one always escapes a quote with a backslash, so in this mode a quote in a value ends the text (SQL injection). Do not combine this mode with a `mysql2` below 3.25.
  - `ANSI_QUOTES`: `"x"` is then a name instead of a text. sumak prints names in backticks and texts in single quotes, so its own SQL reads the same; the double quotes in your raw SQL do not.
- **JSON keys** are quoted as JSONPath members on MySQL and SQLite: `.text("a.b")` reads the key `a.b`. A double quote in a key is written `\u0022` on SQLite.
- **SQL Server.** A boolean predicate in value position prints as `CASE WHEN … END`, `where(or())` prints `(1=0)`, and MERGE ends with `;`. `anyOf` and `allOf` take an array or a subquery and are exported from `sumak/pg`, `sumak/mysql` and `sumak/mssql`.
- **MySQL.** A multi-table UPDATE qualifies its SET columns and refuses `orderBy` and `limit`. The CTE of `INSERT … SELECT` goes where MySQL parses it: `insertInto().with().values()` throws, use `fromSelect`.
- **SQLite.** An upsert from a SELECT gets `WHERE true`, so `ON CONFLICT` is not read as a join.

## Where the functions exist

The MySQL column is the MySQL dialect, MariaDB included. A function MariaDB lacks throws at compile (see [Versions and MariaDB](#versions-and-mariadb)).

| Exported from           | Functions                                                                                                                                                                                                                                                                                                                                                                             |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| all four                | `count`, `sum`, `avg`, `min`, `max`, `stringAgg`, `jsonBuildObject`, `jsonExists`, `textSearch`, `tuple`, `case_`, `caseOn`, `coalesce`, `nullif`, `greatest`, `least`, `now`, `currentTimestamp`, `extract`, `dateAdd`, `dateSub`, `dateDiff`, `rowNumber`, `rank`, `denseRank`, `ntile`, `lag`, `lead`, `firstValue`, `lastValue`, the string and numeric functions not named below |
| `pg`, `mysql`, `sqlite` | `jsonAgg`, `nthValue`, `random`                                                                                                                                                                                                                                                                                                                                                       |
| `pg`, `mysql`, `mssql`  | `stddev` and `variance` (with `Samp`, `Pop`), `jsonValue`, `rollup`, `grouping`, `anyOf`, `allOf`, `repeat`, `reverse`                                                                                                                                                                                                                                                                |
| `pg`, `mysql`           | `anyValue`, `bitAnd`, `bitOr`, `bitXor`, `jsonContains`, `lpad`, `rpad`, `regexpLike`, `regexpReplace`, `regexpSubstr`                                                                                                                                                                                                                                                                |
| `pg`, `sqlite`          | `toJson`, `textRank`, `highlight`                                                                                                                                                                                                                                                                                                                                                     |
| `pg`, `mssql`           | `cube`, `groupingSets`, `dateTrunc`, `jsonQuery`                                                                                                                                                                                                                                                                                                                                      |
| `pg`                    | arrays and `arrayAgg`, `boolAnd`, `boolOr`, `corr`, `covarPop`, `covarSamp`, `regr*`, `percentileCont`, `percentileDisc`, the other `jsonb` functions, the pgvector distances, the `range*`, `trigram*` and [PostGIS](./postgis.md) functions, `regexpMatches`, `overlay`, `age`, `nextval`, `currval`, `setval`, `mergeAction`                                                       |
| `mssql`                 | `mergeActionMssql`                                                                                                                                                                                                                                                                                                                                                                    |
