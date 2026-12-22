# Executing Queries (Driver)

<!-- docs:use getting-started#instances -->

The examples use the schema and `db` of [Getting started](./getting-started.md#quick-start).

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
| `sumak/drivers/aws-data-api`   | `dataApiDriver`       | Aurora PostgreSQL          | `@aws-sdk/client-rds-data` `^3.188.0`                             |
| `sumak/drivers/pglite`         | `pgliteDriver`        | PGlite                     | `@electric-sql/pglite` `>=0.3.0 <0.7`                             |
| `sumak/drivers/mysql2`         | `mysql2Driver`        | MySQL, MariaDB             | `mysql2` `^3.16.0`                                                |
| `sumak/drivers/better-sqlite3` | `betterSqlite3Driver` | SQLite                     | `better-sqlite3` `>=12 <14`                                       |
| `sumak/drivers/node-sqlite`    | `nodeSqliteDriver`    | SQLite                     | `node:sqlite` of Node                                             |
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

## Drivers

| Factory               | `db.transaction()`      | `.stream()`   | A signal or `timeoutMs` stops the statement                                     | `settings` | `db.copyInto()` sends                               | `db.listen()` |
| --------------------- | ----------------------- | ------------- | ------------------------------------------------------------------------------- | ---------- | --------------------------------------------------- | ------------- |
| `pgDriver`            | yes                     | with `cursor` | yes with a pool; a client needs `cancelClient`                                  | yes        | `COPY` with `copyFrom`, else `INSERT`               | with a pool   |
| `postgresJsDriver`    | yes                     | yes           | yes                                                                             | yes        | `COPY`                                              | yes           |
| `neonHttpDriver`      | no, use `db.batch()`    | no            | the call rejects, the statement can run on                                      | no         | `INSERT`                                            | no            |
| `dataApiDriver`       | yes, without savepoints | no            | the call rejects, the statement can run on                                      | yes        | `INSERT`                                            | no            |
| `pgliteDriver`        | yes                     | no            | no, a statement refuses `timeoutMs`                                             | yes        | `INSERT`                                            | yes           |
| `mysql2Driver`        | yes                     | yes           | with `cancelConnection`                                                         | yes        | `INSERT`                                            | no            |
| `betterSqlite3Driver` | yes                     | yes           | no, a statement refuses `timeoutMs`                                             | no         | `INSERT`                                            | no            |
| `nodeSqliteDriver`    | yes                     | yes           | no, a statement refuses `timeoutMs`                                             | no         | `INSERT`                                            | no            |
| `bunSqlDriver`        | yes                     | no            | yes on PostgreSQL; on MySQL and MariaDB the call rejects, the statement runs on | yes        | `COPY` on PostgreSQL, `INSERT` on MySQL and MariaDB | on PostgreSQL |
| `bunSqliteDriver`     | yes                     | yes           | no, a statement refuses `timeoutMs`                                             | no         | `INSERT`                                            | no            |
| `d1Driver`            | no, use `db.batch()`    | no            | no, a statement refuses `timeoutMs`                                             | no         | `INSERT`                                            | no            |
| `libsqlDriver`        | yes                     | no            | no, a statement refuses `timeoutMs`                                             | no         | `INSERT`                                            | no            |
| `mssqlDriver`         | yes                     | yes           | yes                                                                             | yes        | `INSERT`                                            | no            |

What [`db.listen()`](./running-queries.md#listening-to-a-channel) holds: `pgDriver` takes a client out of the pool for each listener and closes it at the end, so `max` has to leave room. `postgresJsDriver` and `bunSqlDriver` open one connection next to the pool for all listeners, on which `init` does not run. `bunSqlDriver` reports a lost connection only once the client has connected again.

The drivers for PostgreSQL, MySQL and MariaDB take the four standard isolation levels, `mssqlDriver` also `SNAPSHOT`, and those for SQLite none.

What a driver cannot do throws `UnsupportedDriverFeatureError` before anything is sent. [Runtime guarantees](./runtime-guarantees.md) says what happens to the statement and to the connection after an abort, a time limit, a failed ROLLBACK or a `break`, for each driver.

## Driver options

The second argument of the factory. For `dataApiDriver` it names [the cluster](#rds-data-api). `neonHttpDriver`, `d1Driver` and `libsqlDriver` have none.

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

## postgres.js

```ts norun
import postgres from "postgres"
import { sumak } from "sumak"
import { postgresJsDriver } from "sumak/drivers/postgres-js"
import { pgDialect } from "sumak/pg"

const sql = postgres(process.env.DATABASE_URL!)
const db = sumak({ dialect: pgDialect(), driver: postgresJsDriver(sql), schema })
```

- Do not give the client a `transform` that renames columns: sumak reads the rows by the names it printed. Use [`casing` or `.name()`](./schema.md#schema) in the schema.
- Your own parsers for `date`, `timestamp` and `interval` are not used.

## Neon over HTTP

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

## RDS Data API

Aurora PostgreSQL over HTTPS, for a Lambda without a connection pool:

```ts norun
import { RDSData } from "@aws-sdk/client-rds-data"
import { sumak } from "sumak"
import { dataApiDriver } from "sumak/drivers/aws-data-api"
import { pgDialect } from "sumak/pg"

const driver = dataApiDriver(new RDSData({}), {
  resourceArn: process.env.CLUSTER_ARN!,
  secretArn: process.env.SECRET_ARN!,
  database: "app",
})
const db = sumak({ dialect: pgDialect(), driver, schema })
```

- Pass an `RDSData`, not an `RDSDataClient`.
- The service gives every parameter a type of its own, so sumak casts one that meets a column to the type of the column: `"id" = $1::int4`. In a `sql` template a text stays text: write `${id}::uuid` there.
- `db.transaction()` works, with isolation levels and settings. A transaction inside a transaction, `db.connection()` and `.stream()` are refused.
- The service allows 1 MiB for one result and three minutes between two statements of a transaction. It cannot return a `uuid[]`: cast it to `text[]`.
- It keeps no session, so a migration needs `lock: false` or `--no-lock`.

## PGlite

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

## SQLite in Node and Bun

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

## Bun.SQL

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

## Cloudflare D1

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

## libSQL and Turso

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

## Writing a driver

A driver is any object with `query(sql, params)`, `execute(sql, params)` and `capabilities`. [`driverContract()`](./testing.md#checking-a-driver) checks one. For a single client, declare `connection: "single"`, and sumak sends BEGIN, COMMIT and ROLLBACK itself:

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

| Capability        | Values                                                                                                                                                                           |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dialect`         | `"pg"`, `"mysql"`, `"sqlite"` or `"mssql"`; must be the dialect of `sumak()`                                                                                                     |
| `transactions`    | `"interactive"`: `db.transaction()` works. `"batch"`: only `batch()` is atomic. `"none"`                                                                                         |
| `savepoints`      | whether a nested `transaction()` works                                                                                                                                           |
| `isolation`       | the isolation levels a transaction can ask for                                                                                                                                   |
| `stream`          | `false`; `"exclusive"`: no other statement on the connection while a stream is open; `"interleaved"`: others may run                                                             |
| `cancel`          | `"server"`: a signal stops the statement on the database. `"local"`: the call rejects, the statement runs on. `"none"`: `timeoutMs` is refused                                   |
| `namedStatements` | whether `options.statementName` keeps a prepared statement                                                                                                                       |
| `settings`        | whether `transaction()` applies `options.settings`                                                                                                                               |
| `copy`            | whether there is a `copy()`                                                                                                                                                      |
| `listen`          | optional: whether there is a `listen()`                                                                                                                                          |
| `castParams`      | optional, PostgreSQL only: `true` when the client gives every parameter a type of its own. sumak then casts one that meets a column to the type of the column: `"id" = $1::uuid` |
| `maxParameters`   | optional: the most values one statement may bind, when the client allows fewer than the database                                                                                 |
| `integers`        | optional: `"safe"` when the client reads no integer past 2^53 exactly; a `bigint()` column that holds one then throws                                                            |

`sumak()` throws `InvalidConfigError` when they are missing, are for another dialect, or promise a method the driver lacks.

The other members are optional:

| Member                                         | What it is for                                                                                                                    |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `name`                                         | the driver's name in messages                                                                                                     |
| `transaction(fn, options)`, `pin(fn, options)` | a pool: one connection for a transaction, or without one                                                                          |
| `stream(sql, params, options)`                 | `.stream()`; `options.batchSize` is always set                                                                                    |
| `batch(statements, options)`                   | runs every statement or none, for `db.batch()` and `db.insertMany()`                                                              |
| `copy(sql, chunks, options)`                   | sends the text of a `COPY … FROM STDIN` and returns the number of rows                                                            |
| `listen(channel, options)`                     | sends the `LISTEN` for `db.listen()`, calls `options.onMessage` and `options.onLost`, and resolves with the function that ends it |
| `errorInfo(error)`                             | says where the client keeps the code, constraint, table and column of an error                                                    |
| `close()`                                      | called once by `db.close()`                                                                                                       |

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
