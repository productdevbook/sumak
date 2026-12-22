# Compiled Queries

<!-- docs:use getting-started#instances -->

The examples use the schema and `db` of [Getting started](./getting-started.md#quick-start).

**Writing a query and running one are two different phases, and this is where
you say so.** A query's shape is fixed where you type it; only the values change
per request. Compile it once, at module load, and a request does nothing but
fill in the parameters.

Measured on a Linux x86-64 laptop, Node 24, for the same query:

| path                                 | per call |
| ------------------------------------ | -------: |
| `.toSQL()` — rebuilds and recompiles | ~3,200ns |
| `.toCompiled()` — no parameters      |   ~6.7ns |
| `.toCompiled()` — one parameter      |   ~5.8ns |
| `.toCompiled()` — two parameters     |  ~12.1ns |

Everything the pipeline does — hooks, rewrite rules, plugin transforms,
normalization, printing — happens once, when the query is compiled. Nothing is
left for the request but building the parameter array.

Two things are read at every call instead. A function `tenantId` of
`multiTenant` is called for each call of the compiled query, so one compiled
query serves every tenant. A function `ability` of `caslAuthz` decides the SQL
itself, so a query compiled on that instance compiles again at every call. So
does a write into which `audit({ userId })` or `defaults()` puts a value.

It also buys something the numbers above do not show, and this is the larger
half. A compiled query's SQL text is fixed, so it is sent to PostgreSQL as a
**named prepared statement** — parsed and planned once per connection, then
reused. Against pglite the same query costs 243µs prepared and 303µs not, and
that 60µs is twenty times what compiling ever cost. Nothing is required to opt
in: `.toCompiled()` carries a `statementName`, `sumak_` and 12 hex digits of a
hash of its SQL, and `pgDriver` uses it. It keeps at most 256 names on a
connection; `namedStatements` in the [driver options](./drivers.md#driver-options) changes
that or turns it off. Drivers that cannot keep prepared statements ignore the name.

Measured end to end, a single query against a local engine shows no difference
— ~330µs either way — because the compile it removes is ~1% of that. The split
pays on a cold start, under CPU pressure, and through the plan reuse above.

Reach for `.toSQL()` when the query's shape genuinely varies per request, and
for `.toCompiled()` everywhere else.

## `.toCompiled()`

Every builder has a `.toCompiled<P>()` method that ends the chain and returns
a reusable query function. `placeholder(name)` marks a value that comes later:

```ts
import { placeholder } from "sumak"

const findUser = db
  .selectFrom("users")
  .select("id", "name")
  .where(({ users }) => users.id.eq(placeholder("userId")))
  .toCompiled<{ userId: number }>()

findUser({ userId: 42 })
// { sql: 'SELECT "id", "name" FROM "users" WHERE ("id" = $1)', params: [42] }

findUser.sql // pre-baked SQL string
```

It runs, too — the fast path is not the inconvenient one. The rows are typed like the query's:

```ts norun
import { placeholder } from "sumak"

const findUser = db
  .selectFrom("users")
  .select("id", "name")
  .where(({ users }) => users.id.eq(placeholder("userId")))
  .toCompiled<{ userId: number }>()

const rows = await findUser.many({ userId: 42 }) // { id: number; name: string }[]
const row = await findUser.one({ userId: 42 }) // one row, or throws
const maybe = await findUser.first({ userId: 42 }) // one row, or null

// Also works on UPDATE / INSERT / DELETE; run() returns the rows touched
const renameUser = db
  .update("users")
  .set({ name: placeholder("newName") })
  .where(({ users }) => users.id.eq(placeholder("id")))
  .toCompiled<{ id: number; newName: string }>()

await renameUser.run({ id: 1, newName: "ada" })
```

## Inside a transaction

A compiled query captures the instance it was built from — that is what lets it
run itself. A transaction holds its own connection, so a query compiled outside
one would send its statement down the pool and commit while the transaction
around it rolls back. Bind it first:

```ts norun
import { placeholder } from "sumak"

const addUser = db
  .insertInto("users")
  .values({ name: placeholder("name"), email: placeholder("email") })
  .toCompiled<{ name: string; email: string }>()

await db.transaction(async (tx) => {
  await tx.prepared(addUser).run({ name: "Ada", email: "ada@example.com" }) // on the transaction's connection
})
```

`tx.prepared(...)` compiles the SQL again for that instance — once, not per
call — and leaves the original untouched. Compiling inside the transaction
block works too; `prepared` exists so a query defined at module load can be
reused there.
