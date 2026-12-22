# Running queries

<!-- docs:use getting-started#instances -->

The examples use the schema and `db` of [Getting started](./getting-started.md#quick-start).

## Execute methods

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

## Checking rows

`.validateWith(schema)` passes every row through a [Standard Schema](https://standardschema.dev) (Zod, Valibot, ArkType, or one from [`sumak/validate`](./schema.md#validators-from-the-schema)). The row becomes what the schema returns, in value and type.

```ts norun
import { z } from "zod"

const rows = await db
  .selectFrom("users")
  .select("id", "age")
  .validateWith(z.object({ id: z.number(), age: z.number().nullable() }))
  .many()
```

It is on selects, on writes with `returning()` and on `db.raw`, and runs after decoding and the result plugins. A row that does not fit throws `ResultValidationError` with `rowIndex` and `issues`. On a write the statement has already run by then: use a transaction to undo it. `.exec()` and a query used as a subquery are not checked.

## Streaming rows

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

## Time limits and cancelling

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

The call rejects at once. Whether the statement also stops on the server depends on the [driver](./drivers.md#drivers). A `pg` pool does it out of the box; mysql2 needs a way to open a second connection:

```ts norun
import * as mysql from "mysql2/promise"
import { mysql2Driver } from "sumak/drivers/mysql2"

const config = { uri: process.env.DATABASE_URL }
const driver = mysql2Driver(mysql.createPool(config), {
  cancelConnection: () => mysql.createConnection(config),
})
```

Behind PgBouncer use `pgDriver(pool, { cancel: "local" })`: the process a client knows there is not the one that runs its statement.

## Many statements in one call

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

## Many rows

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

## Rows from a stream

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
- The [events](./observability.md) of a `COPY` have the operation `COPY`; those of the INSERTs have `INSERT`.
- When the source throws, nothing is written and you get its error.
- Do not read the source from the connection you write to: both sides wait for ever.
- PostgreSQL refuses `COPY` into a table with row level security for a role the policies apply to.

## Read replicas

`withReplicas()` adds the drivers of read replicas to an instance. `db` still sends everything to the primary, reads included; `db.replica` is the next replica in turn:

```ts norun
import { Pool } from "pg"
import { sumak, withReplicas } from "sumak"
import { pgDriver } from "sumak/drivers/pg"
import { pgDialect } from "sumak/pg"

const primary = new Pool({ connectionString: process.env.DATABASE_URL })
const standby = new Pool({ connectionString: process.env.REPLICA_URL })
const db = withReplicas(sumak({ dialect: pgDialect(), schema, driver: pgDriver(primary) }), [
  pgDriver(standby),
])

const replica = db.replica
const users = await replica.selectFrom("users").select("id", "name").many()
await db.insertInto("users").values({ name: "Ada", email: "ada@example.com" }).exec()
```

- Each read of `db.replica` takes the next replica, so keep it in a constant for queries that belong together.
- A replica can be behind. Read what you have just written from `db`.
- A replica only reads. It has no writes, `raw`, `batch`, `listen`, `connection` or transactions: calling one is a type error, and throws `InvalidQueryError` in JavaScript. So does a row lock.
- sumak does not see a function that writes, such as `nextval()`. Give the replica a database user that can only read.
- `replica.prepared(query)` runs a [compiled](./compiled-queries.md) SELECT there.
- Plugins, hooks, the context and `onQuery` are those of `db`; [`event.target`](./observability.md#query-events) says which server a statement went to.
- The instance needs a driver, and the list at least one, all of the same dialect; else `InvalidConfigError`. Where there is no replica, such as in development, pass the driver of the primary again.
- `db.close()` closes all of them.

## Listening to a channel

`db.listen()` reads the notifications of a PostgreSQL channel:

```ts norun
const stop = new AbortController()

for await (const { payload } of await live.listen("posts_changed", { signal: stop.signal })) {
  console.log(payload)
}
```

`pg_notify` sends one, in a transaction at its COMMIT:

```ts
db.raw`SELECT pg_notify(${"posts_changed"}, ${"42"})`.toSQL()
// SELECT pg_notify($1, $2)
// params: ["posts_changed","42"]
```

- The call resolves when the server listens. Messages sent before that are not read.
- The listener holds a connection until you leave the loop, call its `close()`, or an `await using` block ends. `signal` ends it with `AbortError`, and `db.close()` with `ConnectionClosedError`.
- When the connection is lost, the loop gives the messages that had arrived and then throws a `DbError` of kind `"connection"`. It does not connect again: what was sent meanwhile is gone, so read the tables again and call `listen()` again.
- At most `maxWaiting` messages wait to be read, 10,000 by default. One more ends the listener with `ConnectionClosedError`, after those that waited.
- The channel name is quoted, so `Posts` and `posts` are two channels. PostgreSQL takes a payload below 8000 bytes: send an id, not the row.
- On another database the call is a type error. A driver that cannot listen throws `UnsupportedDriverFeatureError`: see [the table of drivers](./drivers.md#drivers). The instance of a transaction or of `db.connection()` refuses it.

## Closing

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

## Limits

A statement that binds more values than the database accepts throws `ParameterLimitError` when it is compiled, before anything is sent: `INSERT INTO "users" binds 70000 parameters; pg allows 65535. Split the rows into several inserts`. The limits are 65535 on PostgreSQL, MySQL and MariaDB, 32766 on SQLite and 2098 on SQL Server, which also accepts at most 1000 rows in one `INSERT ... VALUES` (`kind: "rows"`). `LIMIT` and `OFFSET` are parameters and count. `sumak({ maxParameters })` sets another limit, for a pooler that allows less or a server that allows more. `db.compile()`, `.toSQL()`, `.toCompiled()` and `db.prepared()` all check once, when the statement is compiled; a compiled query is not checked again on each call.

A name longer than the database allows throws `IdentifierTooLongError` when the SQL is printed: 63 bytes on PostgreSQL (a longer name would be cut silently), 64 characters on MySQL and MariaDB, 128 on SQL Server; aliases may be 63 bytes, 255 characters and 128 characters. SQLite has no limit. The error has the `unit` it counted in. Names that sumak generates for column constraints stay within 63 bytes: a longer one becomes a 54-byte prefix, `_` and 8 hex digits, the same on every run.
