# Runtime guarantees

What happens to the statement and to the connection when a run does not end the usual way, for each driver sumak ships. The links are the tests that hold each line; `test/docs/runtime-guarantees.test.ts` checks that they exist, that every `sumak/drivers/*` entry has a row in every table, and that the `cancel` table is what the drivers declare.

## What `cancel` a driver declares

`capabilities.cancel` says what a signal or a time limit does to a statement that has already been sent. `server`: the database stops it. `local`: sumak stops waiting, the statement runs to its end. `none`: neither, so `timeoutMs` on a statement is refused.

| Driver                | Made with                    | `cancel` |
| --------------------- | ---------------------------- | -------- |
| `pgDriver`            | a pool                       | `server` |
| `pgDriver`            | a pool and `cancel: "local"` | `local`  |
| `pgDriver`            | a client                     | `local`  |
| `pgDriver`            | a client and `cancelClient`  | `server` |
| `mysql2Driver`        | a pool or a connection       | `local`  |
| `mysql2Driver`        | `cancelConnection`           | `server` |
| `mssqlDriver`         | a pool                       | `server` |
| `betterSqlite3Driver` | a database                   | `none`   |

## Abort

The call rejects with `AbortError` at once. A signal that has already fired sends nothing. In a transaction the ROLLBACK follows once the statement has settled.

| Driver                | What happens to the statement                                                                                                                                           | Tests                                                                                                                                                                                                                                                                         |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pgDriver`            | With `cancel: "server"`, `pg_cancel_backend` goes out over a connection of its own and the pooled connection is destroyed. With `"local"` nothing is sent.              | [over a client of its own, then destroys the pooled one once](../test/drivers/cancel.test.ts)<br>[in a transaction: cancel, the statement settles, ROLLBACK, destroy](../test/drivers/cancel.test.ts)<br>[opens nothing with cancel: "local"](../test/drivers/cancel.test.ts) |
| `mysql2Driver`        | With `cancelConnection`, `KILL QUERY` goes out over that connection and the pooled one is destroyed. Without it nothing is sent.                                        | [with KILL QUERY over cancelConnection, then destroys the connection once](../test/drivers/cancel.test.ts)<br>[only stops waiting without it](../test/drivers/cancel.test.ts)                                                                                                 |
| `mssqlDriver`         | `request.cancel()` stops it.                                                                                                                                            | [with request.cancel()](../test/drivers/cancel.test.ts)<br>[in a transaction before ROLLBACK](../test/drivers/cancel.test.ts)                                                                                                                                                 |
| `betterSqlite3Driver` | A statement is synchronous and cannot be stopped. The signal takes effect before a statement, between two rows of a stream and between two statements of a transaction. | [a signal takes effect between statements and between rows](../test/drivers/better-sqlite3.test.ts)                                                                                                                                                                           |

## Timeout

The call rejects with `QueryTimeoutError`, and the statement ends as it does for an abort.

| Driver                | What `timeoutMs` does                                                                                               | Tests                                                                                                                                                                                |
| --------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pgDriver`            | Limits a statement or a transaction. With `cancel: "server"` the statement is stopped on the server.                | [does the same for a time limit](../test/drivers/cancel.test.ts)<br>[a time limit stops it as well](../test/integration/dockerized/cancel.test.ts)                                   |
| `mysql2Driver`        | Limits a statement or a transaction. With `cancelConnection` the statement is stopped on the server.                | [in a transaction: kill, the statement settles, ROLLBACK, destroy](../test/drivers/cancel.test.ts)<br>[a time limit stops it as well](../test/integration/dockerized/cancel.test.ts) |
| `mssqlDriver`         | Limits a statement or a transaction. The statement is stopped on the server.                                        | [a time limit stops it as well](../test/integration/dockerized/cancel.test.ts)                                                                                                       |
| `betterSqlite3Driver` | Refused on a statement with `UnsupportedDriverFeatureError`. On a transaction it rolls back between two statements. | [timeoutMs is refused on a statement and rolls a transaction back](../test/drivers/better-sqlite3.test.ts)                                                                           |

## A ROLLBACK that fails

The call rejects with what the callback threw. When that is an `Error`, the failure of the ROLLBACK is on its `rollbackError`.

| Driver                | What happens to the connection     | Tests                                                                                                              |
| --------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `pgDriver`            | It is destroyed.                   | [transaction — a failed ROLLBACK destroys the client and keeps the thrown value](../test/drivers/pg.test.ts)       |
| `mysql2Driver`        | It is destroyed.                   | [transaction — %s failing destroys the connection](../test/drivers/mysql2.test.ts)                                 |
| `mssqlDriver`         | The `mssql` package closes it.     | [transaction — a failing commit rejects; a failing rollback keeps the thrown value](../test/drivers/mssql.test.ts) |
| `betterSqlite3Driver` | It stays open: it is the only one. | [transaction — a failed ROLLBACK keeps the thrown error](../test/drivers/better-sqlite3.test.ts)                   |

## Breaking out of a stream

A `break`, a `return` or a throw in the `for await` loop ends the stream before the loop is left.

| Driver                | What happens to the rows that are left                                                                                                                                       | Tests                                                                                                                                                                                                                                                                                                                                         |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pgDriver`            | The cursor is closed and the connection goes back to the pool. Streams need the `cursor` option.                                                                             | [a break closes the cursor and gives the connection back, once each](../test/drivers/pg-stream.test.ts)                                                                                                                                                                                                                                       |
| `mysql2Driver`        | Outside a transaction the connection is destroyed. Inside one, `KILL QUERY` stops the statement when there is a `cancelConnection`; otherwise the rows are read and dropped. | [outside a transaction a break destroys the connection instead of reading the rest](../test/drivers/mysql2-stream.test.ts)<br>[in a transaction a break sends KILL QUERY when it can](../test/drivers/mysql2-stream.test.ts)<br>[in a transaction a break reads the rest, and the next statement runs](../test/drivers/mysql2-stream.test.ts) |
| `mssqlDriver`         | `request.cancel()` stops the request, and the loop is left once it is over.                                                                                                  | [a break cancels the request and waits until it is over](../test/drivers/mssql-stream.test.ts)                                                                                                                                                                                                                                                |
| `betterSqlite3Driver` | They are never read; the statement can run again.                                                                                                                            | [streams a bigint exactly, and can stream the same text again after a break](../test/drivers/better-sqlite3-setup.test.ts)                                                                                                                                                                                                                    |

## Returning a connection to the pool

| Driver                | When it is returned, and when it is destroyed                                                                                                                                                      | Tests                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pgDriver`            | Returned once its statements have settled. Destroyed after a cancel, after a failed COMMIT or ROLLBACK, when a statement was in flight as the signal fired, and when the client reported an error. | [uses a pooled client with a signal, and hands it back when nothing fires](../test/drivers/cancel.test.ts)<br>[transaction — a failed COMMIT rejects and destroys the client](../test/drivers/pg.test.ts)<br>[releases the client on abort, or destroys it with a statement in flight](../test/driver/connection.test.ts)<br>[destroys a client that reported an error while it was out](../test/drivers/cancel.test.ts) |
| `mysql2Driver`        | Returned once its statements have settled. Destroyed after a `KILL QUERY`, after a failed COMMIT or ROLLBACK, and when a setting of the transaction could not be unset.                            | [transaction — START TRANSACTION / COMMIT on one connection, which is released](../test/drivers/mysql2.test.ts)<br>[transaction — %s failing destroys the connection](../test/drivers/mysql2.test.ts)<br>[mysql2: a connection that kept a setting is destroyed, the result stays](../test/driver/transaction-settings.test.ts)                                                                                          |
| `mssqlDriver`         | The `mssql` package returns it after each request. One that sumak holds itself, for `db.connection()` or for settings, is returned once and destroyed when a setting could not be unset.           | [pin — every statement runs on the one acquired connection, text without params as a batch](../test/drivers/mssql.test.ts)<br>[mssql: a connection that kept a setting is destroyed](../test/driver/transaction-settings.test.ts)                                                                                                                                                                                        |
| `betterSqlite3Driver` | There is no pool. The next caller waits until the transaction has ended.                                                                                                                           | [commits two concurrent transactions, one after the other](../test/integration/transaction-sqlite.test.ts)                                                                                                                                                                                                                                                                                                               |

## Adding a driver

Add a row to each table, and to `made` in `test/docs/runtime-guarantees.test.ts` one entry for each way the driver declares `cancel`.
