# Testing

<!-- docs:use getting-started#instances -->

The examples use the schema and `db` of [Getting started](./getting-started.md#quick-start).

> [!NOTE]
> `sumak/testing` is experimental: it can change in any version.

`testDb()` gives a `sumak()` instance on a new database with everything the schema declares. Pass it an empty `PGlite`, or a `better-sqlite3` database for SQLite. `testTransaction()` puts one transaction around a test and rolls it back, so tests share a database and none sees the rows of another:

```ts norun
import assert from "node:assert/strict"
import test from "node:test"

import { PGlite } from "@electric-sql/pglite"
import type { Sumak } from "sumak"
import { testDb, testTransaction } from "sumak/testing"

async function signUp(db: Sumak<typeof schema, "pg">, email: string) {
  await db.transaction(async (trx) => {
    await trx.insertInto("users").values({ name: "Ada", email }).exec()
  })
}

const app = await testDb(schema, new PGlite())
test.after(() => app.close())

test("signUp() stores the user", async () => {
  await using t = await testTransaction(app)
  await signUp(t.db, "ada@example.com")
  const users = await t.db.selectFrom("users").select("email").many()
  assert.deepEqual(users, [{ email: "ada@example.com" }])
})
```

- Give `t.db` to the code under test. A call on `app` itself waits until the test is over, because PGlite and SQLite are one connection; a test that awaits one hangs.
- `t.db.transaction()` is a savepoint. Nothing is committed, so `afterCommit()` callbacks do not run.
- The instance has no plugins: `app.use(...plugins)` returns one with those of your application.
- `testTransaction()` takes any instance whose driver has `db.transaction()`.

`await using` rolls back at the end of the block. Where hooks do it, call `t.rollback()`; a second call does nothing:

<!-- docs:setup
import type { Sumak } from "sumak"

declare const app: Sumak<typeof schema, "pg">
-->

```ts norun
import test from "node:test"

import { testTransaction } from "sumak/testing"
import type { TestTransaction } from "sumak/testing"

let t: TestTransaction<typeof schema, "pg">

test.beforeEach(async () => {
  t = await testTransaction(app)
})
test.afterEach(() => t.rollback())
```

## Checking a driver

`driverContract()` returns the checks that every driver of sumak passes, for any test runner. `capabilities` is what you expect the driver to declare; a call they rule out must be refused:

```ts norun
import { DatabaseSync } from "node:sqlite"
import test from "node:test"

import { nodeSqliteDriver } from "sumak/drivers/node-sqlite"
import { sqliteDialect } from "sumak/sqlite"
import { driverContract } from "sumak/testing"

const cases = driverContract({
  dialect: sqliteDialect(),
  capabilities: {
    dialect: "sqlite",
    transactions: "interactive",
    savepoints: true,
    isolation: [],
    stream: "interleaved",
    cancel: "none",
    namedStatements: false,
    settings: false,
    copy: false,
  },
  make: async () => {
    const file = new DatabaseSync(":memory:")
    return { driver: nodeSqliteDriver(file), dispose: async () => file.close() }
  },
})
for (const { name, run } of cases) test(name, run)
```

Run the cases one after the other: each creates tables named `sumak_conf_*` and drops them. `make()` is called once for each case.
