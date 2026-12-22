# Changelog

Written by `scripts/changelog.ts` from the commits of each release. The code to change for a breaking change is in [MIGRATION.md](MIGRATION.md).

## 1.0.0-rc.3 (2026-12-22)

### Breaking

- triggers on every database and FTS5 tables on SQLite ([#336](https://github.com/productdevbook/sumak/pull/336)). Migrate: [Searches on SQLite](MIGRATION.md#searches-on-sqlite)
- deferrable keys, collations, ON UPDATE CURRENT_TIMESTAMP and indexes on materialized views ([#333](https://github.com/productdevbook/sumak/pull/333)). Migrate: [Migrations keep what the schema does not mention](MIGRATION.md#migrations-keep-what-the-schema-does-not-mention)
- one copy of each helper, tests beside their subject, and no truncateTable() ([#327](https://github.com/productdevbook/sumak/pull/327)). Migrate: [truncateTable() is truncate()](MIGRATION.md#truncatetable-is-truncate)

### Features

- computed fields, partitioned tables and a driver for the RDS Data API ([#339](https://github.com/productdevbook/sumak/pull/339))
- PostGIS, typed ranges and pg_trgm ([#332](https://github.com/productdevbook/sumak/pull/332))
- read replicas and db.listen() ([#331](https://github.com/productdevbook/sumak/pull/331))
- filter and count by a relation ([#330](https://github.com/productdevbook/sumak/pull/330))
- write rows keep the declaration of their column, and the checks use TypeScript 7.1 ([#326](https://github.com/productdevbook/sumak/pull/326))

### Fixes

- no page tells a reader to run the codemod before it is on npm ([#329](https://github.com/productdevbook/sumak/pull/329))

## 1.0.0-rc.2 (2026-12-22)

### Breaking

- sumak needs Node 24 ([#324](https://github.com/productdevbook/sumak/pull/324)). Migrate: [Node 24](MIGRATION.md#node-24)

## 1.0.0-rc.1 (2026-12-22)

Tagged, and not published to npm.

### Breaking

- the result of every function, operator and CASE has the type it says ([#316](https://github.com/productdevbook/sumak/pull/316)). Migrate: [Computed values have their type](MIGRATION.md#computed-values-have-their-type), [sum() and avg() follow their column](MIGRATION.md#sum-and-avg-follow-their-column), [Values next to a computed column](MIGRATION.md#values-next-to-a-computed-column)
- errors hold no parameter value, refused statements name what works, and MariaDB sequences ([#323](https://github.com/productdevbook/sumak/pull/323)). Migrate: [Values on errors](MIGRATION.md#values-on-errors), [Error messages](MIGRATION.md#error-messages), [The operation of db.copyInto()](MIGRATION.md#the-operation-of-dbcopyinto), [Names a database refuses](MIGRATION.md#names-a-database-refuses), [Messages of a refused call](MIGRATION.md#messages-of-a-refused-call)

### Features

- a playground page that prints the SQL of a query per dialect ([#320](https://github.com/productdevbook/sumak/pull/320))
- sumak-codemod rewrites a project from 0.3 to 1.0 ([#318](https://github.com/productdevbook/sumak/pull/318))

## 0.9.0 (2026-12-22)

### Breaking

- the CLI takes the sumak instance, finds renames, and has doctor, init and --json ([#309](https://github.com/productdevbook/sumak/pull/309)). Migrate: [The config takes the sumak instance](MIGRATION.md#the-config-takes-the-sumak-instance), [Statements that lose data need --yes](MIGRATION.md#statements-that-lose-data-need---yes), [Renames stop the command](MIGRATION.md#renames-stop-the-command), [Output and exit codes of the CLI](MIGRATION.md#output-and-exit-codes-of-the-cli)
- a driver conformance kit and drivers for PGlite, node:sqlite and bun:sqlite ([#308](https://github.com/productdevbook/sumak/pull/308)). Migrate: [Database clients](MIGRATION.md#database-clients), [Affected rows on SQLite](MIGRATION.md#affected-rows-on-sqlite), [Bytes on MySQL and SQL Server](MIGRATION.md#bytes-on-mysql-and-sql-server), [Drivers of your own](MIGRATION.md#drivers-of-your-own)

### Features

- SQL files on every database, at run time, below TypeScript 7.1, and schema.sql as the schema ([#314](https://github.com/productdevbook/sumak/pull/314))
- tsc types .sql files against the schema on PostgreSQL ([#306](https://github.com/productdevbook/sumak/pull/306))
- drivers for libSQL and Cloudflare D1, and a database per test ([#313](https://github.com/productdevbook/sumak/pull/313))
- drivers for postgres.js, Neon over HTTP and Bun.SQL ([#312](https://github.com/productdevbook/sumak/pull/312))

## 0.8.0 (2026-12-22)

### Breaking

- a column check keeps the name it is given, and a page of runtime guarantees ([#307](https://github.com/productdevbook/sumak/pull/307)). Migrate: [0.7 to 0.8](MIGRATION.md#07-to-08)
- safe migration plans: lintPlan(), concurrent indexes, NOT VALID constraints and data checks ([#305](https://github.com/productdevbook/sumak/pull/305)). Migrate: [0.7 to 0.8](MIGRATION.md#07-to-08)
- migrate check compares the schema; migrate verify, baseline and squash ([#304](https://github.com/productdevbook/sumak/pull/304)). Migrate: [0.7 to 0.8](MIGRATION.md#07-to-08)
- versioned migration files: migrate generate, up, status, check, hash and createMigrator() ([#303](https://github.com/productdevbook/sumak/pull/303)). Migrate: [0.7 to 0.8](MIGRATION.md#07-to-08)
- streams on pg, mysql2 and mssql, db.batch(), db.insertMany() and db.copyInto() ([#302](https://github.com/productdevbook/sumak/pull/302)). Migrate: [0.7 to 0.8](MIGRATION.md#07-to-08)
- drivers declare capabilities, runs take a time limit, and driver errors are DbError ([#301](https://github.com/productdevbook/sumak/pull/301)). Migrate: [0.7 to 0.8](MIGRATION.md#07-to-08)

### Features

- transactions retry, run callbacks after commit, carry settings and context, and db.close() ([#296](https://github.com/productdevbook/sumak/pull/296))

## 0.7.0 (2026-12-21)

### Breaking

- introspection filters, exact generated types, column comments and rebuilt views ([#292](https://github.com/productdevbook/sumak/pull/292)). Migrate: [0.6 to 0.7](MIGRATION.md#06-to-07)
- LIMIT and OFFSET are bound, unknown columns throw, and new filters, counts and bulk inserts ([#298](https://github.com/productdevbook/sumak/pull/298)). Migrate: [0.6 to 0.7](MIGRATION.md#06-to-07)
- collation, portable string, math and date functions, jsonb operators, full text ranking and vector distances ([#297](https://github.com/productdevbook/sumak/pull/297)). Migrate: [0.6 to 0.7](MIGRATION.md#06-to-07)
- the sql template embeds any expression, SELECT without FROM, and readable SQL output ([#285](https://github.com/productdevbook/sumak/pull/285)). Migrate: [0.6 to 0.7](MIGRATION.md#06-to-07)
- NULLS ordering, FILTER, case-insensitive LIKE, tuples, WITH TIES and JSON paths on every database that can express them ([#290](https://github.com/productdevbook/sumak/pull/290)). Migrate: [0.6 to 0.7](MIGRATION.md#06-to-07)
- one stable query event, labels, redacted logs, and OpenTelemetry names that follow the conventions ([#280](https://github.com/productdevbook/sumak/pull/280)). Migrate: [0.6 to 0.7](MIGRATION.md#06-to-07)

### Features

- relations in the schema and nested rows in one statement ([#291](https://github.com/productdevbook/sumak/pull/291))
- functions as sources, CTE hints, table hints and samples ([#289](https://github.com/productdevbook/sumak/pull/289))
- pages with cursors, validators from the schema, and row types of a query ([#286](https://github.com/productdevbook/sumak/pull/286))
- SQLite tables are rebuilt when a column changes, and type changes lift the keys around them ([#293](https://github.com/productdevbook/sumak/pull/293))
- writes that used to need one database work on the others ([#288](https://github.com/productdevbook/sumak/pull/288))
- lateral joins, distinctOn and row locks on SQL Server, and distinctOn on every database ([#283](https://github.com/productdevbook/sumak/pull/283))
- the migration lock is really taken, and waiting for it or for a table lock has a limit ([#282](https://github.com/productdevbook/sumak/pull/282))

### Fixes

- raw SQL keeps its own grouping next to AND and NOT ([#284](https://github.com/productdevbook/sumak/pull/284))
- queryLimit leaves subqueries alone, cut MariaDB JSON is refused, scalar() decodes like its column, and generateDDL creates enum types ([#279](https://github.com/productdevbook/sumak/pull/279))

## 0.6.1 (2026-12-21)

### Fixes

- raw SQL keeps its own grouping next to AND and NOT ([9255d53](https://github.com/productdevbook/sumak/commit/9255d53dd477266affa531a664fd1db6730cabbf))

## 0.6.0 (2026-12-19)

### Breaking

- the sumak/schema entry and the Selectable aliases are removed, and the CLI uses the instance's dialect ([#277](https://github.com/productdevbook/sumak/pull/277)). Migrate: [0.5 to 0.6](MIGRATION.md#05-to-06)
- dialects carry a server version and a MariaDB flavor ([#274](https://github.com/productdevbook/sumak/pull/274)). Migrate: [0.5 to 0.6](MIGRATION.md#05-to-06)
- MySQL, SQLite and SQL Server types, datetime(6) timestamps and oneOf enumerated text ([#273](https://github.com/productdevbook/sumak/pull/273)). Migrate: [0.5 to 0.6](MIGRATION.md#05-to-06)
- array columns and the PostgreSQL types vector, inet, cidr, macaddr, tsvector, citext, ranges and geometry ([#268](https://github.com/productdevbook/sumak/pull/268)). Migrate: [0.5 to 0.6](MIGRATION.md#05-to-06)
- schemas and sequences in defineSchema ([#267](https://github.com/productdevbook/sumak/pull/267)). Migrate: [0.5 to 0.6](MIGRATION.md#05-to-06)
- index options: expressions, INCLUDE, opclass, NULLS, COLLATE, WITH and prefix length ([#266](https://github.com/productdevbook/sumak/pull/266)). Migrate: [0.5 to 0.6](MIGRATION.md#05-to-06)
- a column has a TypeScript key and a database name ([#264](https://github.com/productdevbook/sumak/pull/264)). Migrate: [0.5 to 0.6](MIGRATION.md#05-to-06)
- identity columns, $defaultFn and $onUpdate ([#269](https://github.com/productdevbook/sumak/pull/269)). Migrate: [0.5 to 0.6](MIGRATION.md#05-to-06)

### Features

- MySQL upserts read the row alias, and like takes an escape ([#276](https://github.com/productdevbook/sumak/pull/276))
- statements and names over the database limits fail at compile time ([#275](https://github.com/productdevbook/sumak/pull/275))
- roles, grants and tables in another database ([#271](https://github.com/productdevbook/sumak/pull/271))
- customType and a TypeScript type per column ([#265](https://github.com/productdevbook/sumak/pull/265))

### Fixes

- a migration step is one statement, and bigint and JSON defaults are printed ([#272](https://github.com/productdevbook/sumak/pull/272))
- plugins match tables whose key names a schema ([#270](https://github.com/productdevbook/sumak/pull/270))

## 0.5.1 (2026-12-19)

### Fixes

- plugins match tables whose key names a schema ([6419f99](https://github.com/productdevbook/sumak/commit/6419f99e8bfb0bdfc045018e41d18834e9c01ce8))

## 0.5.0 (2026-12-19)

### Breaking

- dataMasking follows the column, and result plugins say whether they stream ([#261](https://github.com/productdevbook/sumak/pull/261)). Migrate: [0.4 to 0.5](MIGRATION.md#04-to-05)
- columns encode what you write and decode what you read ([#259](https://github.com/productdevbook/sumak/pull/259)). Migrate: [0.4 to 0.5](MIGRATION.md#04-to-05)
- insertId on MySQL and SQLite, and .first() / .one() bound the query ([#258](https://github.com/productdevbook/sumak/pull/258)). Migrate: [0.4 to 0.5](MIGRATION.md#04-to-05)
- every error has a stable code ([#254](https://github.com/productdevbook/sumak/pull/254)). Migrate: [0.4 to 0.5](MIGRATION.md#04-to-05)
- each name lives in one entry, checked by an API report ([#255](https://github.com/productdevbook/sumak/pull/255)). Migrate: [0.4 to 0.5](MIGRATION.md#04-to-05)
- type errors read as messages, and rows need RETURNING at run time ([#253](https://github.com/productdevbook/sumak/pull/253)). Migrate: [0.4 to 0.5](MIGRATION.md#04-to-05)

### Features

- drivers: the SQL Server driver binds typed parameters ([#260](https://github.com/productdevbook/sumak/pull/260))

### Fixes

- drivers: mysql2Driver and mssqlDriver accept the real clients' types ([#257](https://github.com/productdevbook/sumak/pull/257))

## 0.4.1 (2026-12-19)

### Fixes

- mysql2 and mssql clients type-check, and generated schema code imports from sumak/ddl ([11fb4e1](https://github.com/productdevbook/sumak/commit/11fb4e17b2b9d1974142edbecb06f0a6afaecec6))

## 0.4.0 (2026-12-19)

### Breaking

- row scoping covers every position and rewrites keep every predicate ([#250](https://github.com/productdevbook/sumak/pull/250)). Migrate: [0.3 to 0.4](MIGRATION.md#03-to-04)
- transactions honour their options, nest as savepoints and stay on one connection ([#249](https://github.com/productdevbook/sumak/pull/249)). Migrate: [0.3 to 0.4](MIGRATION.md#03-to-04)
- migration plans are ordered, compared and reported correctly ([#248](https://github.com/productdevbook/sumak/pull/248)). Migrate: [0.3 to 0.4](MIGRATION.md#03-to-04)
- literals and T-SQL print the way each engine reads them ([#247](https://github.com/productdevbook/sumak/pull/247)). Migrate: [0.3 to 0.4](MIGRATION.md#03-to-04)
- only plain values are bound as parameters ([#246](https://github.com/productdevbook/sumak/pull/246)). Migrate: [0.3 to 0.4](MIGRATION.md#03-to-04)
- MySQL and SQLite print what their parsers accept ([#244](https://github.com/productdevbook/sumak/pull/244)). Migrate: [0.3 to 0.4](MIGRATION.md#03-to-04)
- set operations keep the grouping the builder wrote ([#245](https://github.com/productdevbook/sumak/pull/245)). Migrate: [0.3 to 0.4](MIGRATION.md#03-to-04)
- CLI flags never swallow the subcommand ([#243](https://github.com/productdevbook/sumak/pull/243)). Migrate: [0.3 to 0.4](MIGRATION.md#03-to-04)

## 0.3.0 (2026-12-17)

### Breaking

- sumak 0.3, one schema and one query core ([#242](https://github.com/productdevbook/sumak/pull/242)). Migrate: [0.2 to 0.3](MIGRATION.md#02-to-03)
