# Introspection

<!-- docs:use schema-as-code#catalog -->

The examples use the schema of [Schema as code](./schema-as-code.md).

Read a live database's schema and generate matching sumak TypeScript code. The functions are in `sumak/introspect`.

```ts norun
import { writeFileSync } from "node:fs"

import { generateSchemaCode, introspect } from "sumak/introspect"

const found = await introspect(live.driver(), "pg") // IntrospectedSchema

// Emit a file you can commit next to your app:
writeFileSync("schema.ts", generateSchemaCode(found))
```

Per-dialect entry points: `introspectPg`, `introspectMysql`, `introspectSqlite`, `introspectMssql`. They all normalize to the same `IntrospectedSchema` shape, so the generator and the migration diff do not care which engine produced it.

## What's recovered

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
- Collations other than the default as `.collate()`, deferrable foreign keys (PostgreSQL, SQLite) and unique keys (PostgreSQL) with their `deferrable`, and MySQL `ON UPDATE CURRENT_TIMESTAMP` as `.onUpdateNow()`.
- A MySQL `ENUM`, and on PostgreSQL and SQLite a CHECK named `<table>_<column>_check` that holds a text column to a list of values, is `text().oneOf([...])`.
- PostgreSQL partitioned tables with [`partitionBy` and `partitions`](./schema.md#partitioned-tables), and the shape and SRID of a [PostGIS](./postgis.md) column.

## Choosing what is read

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

## What `generateSchemaCode` emits

- `generateSchemaCode(found, { casing })` takes `"auto"` (the default), `"snake_case"` or `"none"`. With `auto`, a live schema whose columns all fit snake_case is written with `casing: "snake_case"` and camelCase keys; `none` keeps the database names as keys.
- Namespaces: `introspect(driver, "pg", { schema: ["public", "billing"] })` reads several, and the output has `schemas`, the qualified table keys and the sequences no column owns (see [Namespaces and sequences](./migrations.md#namespaces-and-sequences)).
- Roles: `introspect(driver, "pg", { roles: ["app_user"] })` reads those roles and their grants on the introspected tables, and the output has `roles` and `grants` (see [Roles and grants](./migrations.md#roles-and-grants)).
- `DEFAULT` literals (number, string, boolean, `NULL`) become `.defaultTo(<literal>)`. PostgreSQL `'x'::text` casts are accepted.
- The `now()` / `CURRENT_TIMESTAMP` / `CURRENT_DATE` / `CURRENT_TIME` family and `gen_random_uuid()` (PostgreSQL), `getdate()` / `newid()` and friends (SQL Server) become `.defaultTo(sql`…`)`. The output then starts with `import { sql } from "sumak"` next to the schema import.
- `serial` / `bigserial` defaults are implied by the column factory.
- Any other `DEFAULT` expression becomes `.defaultTo(sql`…`)` with the SQL text of the catalog.
- Composite keys, CHECK constraints and constraints with a name of their own go in a `constraints` object, indexes in `indexes`. Check bodies are the raw SQL the catalog reports.
- What the schema cannot declare, such as a MySQL FULLTEXT index, is left out with a `// TODO:` comment.

## Enums, views, functions, triggers, RLS and policies (PostgreSQL)

`introspectPg` also returns `enums`, `views`, `functions`, `triggers`, `rls` and `policies` (objects owned by an extension are skipped, views come in dependency order). When any exist, `generateSchemaCode` emits a `defineSchema({ … })` module with the chained `.functions()`, `.views()`, `.triggers()`, `.rls()` and `.policies()` calls, and enum columns become `<enum>.column()`. Tables-only output stays a plain schema. View queries, function bodies, trigger `WHEN` and policy `USING` / `WITH CHECK` are the SQL text the catalog reports, written with `fromSql`, `.rawBody()` and `sql` templates; plpgsql is not turned back into the typed builder.

Materialized views come with their indexes, as `materialized(fromSql(…), { indexes })`.

Triggers are read on MySQL, MariaDB, SQLite and SQL Server too, and written with [`.body()`](./schema-as-code.md#other-dialects). FTS5 tables of SQLite are written as [`fts5()`](./full-text-search.md#sqlite).

Not recovered: view options, languages other than `sql` and `plpgsql`, procedures, aggregates, `RETURNS TABLE`, function `SET` / cost / leakproof, trigger enabled state, constraint triggers, enums outside the schema, roles you did not ask for. A policy on a table without RLS is emitted as a TODO comment.
