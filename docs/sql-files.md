# SQL files

<!-- docs:use getting-started#instances -->

The examples use the schema and `db` of [Getting started](./getting-started.md#quick-start).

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

## Types of columns and parameters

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

## SQLite

Set `"dialect": "sqlite"`. The files are checked in memory with `node:sqlite`, which needs Node 24.10 or newer:

```sql
-- @param active users.active
-- @column total number
SELECT id, name, count(*) OVER () AS total
FROM users
WHERE active = :active
```

## MySQL, MariaDB and SQL Server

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

## Running SQL files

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

## Building with tsc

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

## Below TypeScript 7.1

TypeScript 5.9 to 7.0 reads the types from files that `sumak sql types` writes. Set `"allowArbitraryExtensions": true` in `compilerOptions`, keep the `contentMappers` entry, and commit the files:

| Command                   | What it does                                                                                |
| ------------------------- | ------------------------------------------------------------------------------------------- |
| `sumak sql types`         | Writes `top-spenders.d.sql.ts` beside `top-spenders.sql`, and removes one that is left over |
| `sumak sql types --check` | Writes nothing; exits 2 when a file is missing, stale or left over                          |
| `sumak sql check`         | Reports the errors of every SQL file as `file:line:column: message`                         |
| `sumak sql build`         | Writes the modules, see [Building with tsc](#building-with-tsc)                             |

An error in a SQL file makes each of them exit 1. `--tsconfig <path>` names another config, and none of them reads `sumak.config.ts`.

## A schema written in SQL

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

## SQL files and plugins

A plugin cannot add its filter to a SQL file. When `multiTenant`, `caslAuthz` or `softDelete` lists a table the file uses, also through a view, the call throws `RowScopeError` before anything is sent. The same happens when the file calls a function that can read tables the database does not report. Write the filter yourself and give the reason:

```sql
-- @unscoped the billing report counts every tenant
SELECT count(*) AS invoices FROM invoices
```

A plugin of your own that filters rows names its tables in `rowScope: { plugin, tables }`, and SQL files on them are refused too.
