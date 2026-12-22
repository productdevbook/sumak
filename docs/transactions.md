# Transactions

<!-- docs:use getting-started#instances -->

The examples use the schema and `db` of [Getting started](./getting-started.md#quick-start).

## `db.transaction()` — scoped execution (needs a driver)

When a `Driver` is configured (see [Executing Queries](./drivers.md#executing-queries-driver)), wrap a block of work in a real transaction. It commits when the callback resolves and rolls back when it throws. The callback gets the same typed object, bound to the transaction's connection:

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

The options reach the driver, or the call throws before anything is sent. An option the dialect cannot honour is an error: `isolation` on SQLite, `deferrable` outside PostgreSQL, `consistentSnapshot` outside MySQL, `readOnly` on SQLite and SQL Server, `locking` outside SQLite. SQLite transactions begin with `BEGIN IMMEDIATE` unless `locking` says otherwise. `{ signal }` takes an `AbortSignal`: when it fires, the call rejects with `AbortError` and the transaction does not commit. `{ timeoutMs }` limits the whole transaction, the wait for a connection included.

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

**After a deadlock.** A deadlock, a serialization failure or a lock wait timeout of MySQL ends the transaction: no further statement is sent, and `db.transaction()` rejects with that error even if the callback caught it.

**Several connections.** A pooled driver may send each call over another connection, so `db.transaction()` needs its `transaction()` method and `db.connection()` its `pin()`. A driver with `connection: "single"` needs neither. `neonHttpDriver` and `d1Driver` have neither and refuse both calls; there `db.batch()` is what is atomic. The other drivers in `sumak/drivers/*` have what they need; for your own see [Writing a driver](./drivers.md#writing-a-driver). A compiled query built outside the block must go through `trx.prepared(query)` (see [Compiled Queries](./compiled-queries.md#compiled-queries)).

## Retry

`retry` runs the callback again after a deadlock or a serialization failure, each time in a new transaction with a new `trx`:

```ts norun
await db.transaction(
  async (trx) => {
    await trx
      .update("posts")
      .set({ views: 1 })
      .where(({ posts }) => posts.id.eq(1))
      .exec()
  },
  { isolation: "SERIALIZABLE", retry: { attempts: 3, backoffMs: (n) => 20 * 2 ** n } },
)
```

- `attempts` counts every run, the first included. `backoffMs` is the wait before the next one; the default is the function above.
- Any other error is thrown at once. The error of the last run has `attempts`.
- `signal` and `timeoutMs` cover all runs together.
- The callback must be safe to run twice. Put mails, queues and other side effects in `afterCommit()`.

## After the outcome

`trx.afterCommit(fn)` runs after COMMIT, and `trx.afterRollback(fn)` after a rollback, before `db.transaction()` settles and one at a time in the order you gave them:

<!-- docs:setup
const mailer = { welcome: async (address: string) => void address }
-->

```ts norun
await db.transaction(async (trx) => {
  await trx.insertInto("users").values({ name: "Ada", email: "ada@example.com" }).exec()
  trx.afterCommit(() => mailer.welcome("ada@example.com"))
})
```

- A nested transaction that rolls back drops its `afterCommit()` callbacks and runs its `afterRollback()` ones. One that succeeds leaves both to the transaction around it.
- When the connection is lost during COMMIT neither runs, because the outcome is not known.
- A callback that throws changes nothing about the transaction. The error goes to `onQuery` as an `error` event with `txPhase` `"after-commit"` or `"after-rollback"`, and to `console.error` when there is no listener.

## A transaction you end yourself

`db.startTransaction(options)` returns the transaction as an object, for code that does not fit in one callback:

```ts norun
await using trx = await db.startTransaction()

await trx.insertInto("users").values({ name: "Ada", email: "ada@example.com" }).exec()
await trx.savepoint("post")
await trx.insertInto("posts").values({ userId: 1, title: "Hello" }).exec()
await trx.rollbackTo("post")
await trx.commit()
```

```sql
BEGIN
INSERT INTO "users" ("name", "email") VALUES ($1, $2)
SAVEPOINT "post"
INSERT INTO "posts" ("userId", "title") VALUES ($1, $2)
ROLLBACK TO SAVEPOINT "post"
COMMIT
```

- It has `commit()`, `rollback()`, `savepoint(name)`, `rollbackTo(name)` and `release(name)`. SQL Server has no release, so nothing is sent there.
- With `await using`, leaving the block without `commit()` or `rollback()` rolls back. Without it, always call one: the connection is held until then.
- After either, every call rejects with `TransactionClosedError`.
- It takes the options of `db.transaction()` except `retry`, and cannot begin inside a transaction.
- A savepoint name is letters, digits and underscores, and does not start with `sumak_sp_`.

## Session settings for row level security

`settings` sets values for one transaction, right after BEGIN. A policy in the database can read them:

```ts norun
const titles = await db.transaction((trx) => trx.selectFrom("posts").select("title").many(), {
  settings: { "app.tenant_id": 7 },
})
```

```sql
CREATE POLICY tenant ON posts
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::int);
```

|                | Sent                                                   | Read it with                             |
| -------------- | ------------------------------------------------------ | ---------------------------------------- |
| PostgreSQL     | `SELECT set_config($1, $2, true)`                      | `current_setting('app.tenant_id', true)` |
| MySQL, MariaDB | `SET @app.tenant_id = ?`                               | `@app.tenant_id`                         |
| SQL Server     | `EXEC sp_set_session_context @key = @p0, @value = @p1` | `SESSION_CONTEXT(N'app.tenant_id')`      |
| SQLite         | throws `UnsupportedDialectFeatureError`                |                                          |

- A name is two lower-case words with a dot. A value is a string, a finite number, a boolean or a bigint, and arrives as text.
- The value is gone when the transaction ends, so the next user of the connection does not see it. On PostgreSQL it then reads as an empty string, which is why the policy has `nullif`.
- The owner of the table and superusers bypass a policy: connect as another role, or use `FORCE ROW LEVEL SECURITY`.

## Lower-level TCL builders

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

## Dialect-specific options

```ts
import { tx } from "sumak"

mysqlDb.compile(tx.begin({ consistentSnapshot: true, readOnly: true }))
// START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY

// or DEFERRED / EXCLUSIVE
sqliteDb.compile(tx.begin({ locking: "IMMEDIATE" }))
// BEGIN IMMEDIATE

mssqlDb.compile(tx.setTransaction({ isolation: "SNAPSHOT" }))
// SET TRANSACTION ISOLATION LEVEL SNAPSHOT
```

## Dialect differences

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
