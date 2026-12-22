# Query events and logging

<!-- docs:use getting-started#instances -->

The examples use the schema and `db` of [Getting started](./getting-started.md#quick-start).

## Query events

`onQuery` gets an event at the start of every driver call and one at its end or error:

```ts norun
import { sumak } from "sumak"
import { pgDialect } from "sumak/pg"

const db = sumak({
  dialect: pgDialect(),
  driver,
  schema,
  onQuery: (event) => {
    if (event.phase === "end") console.log(event.operation, event.tables, event.durationMs)
  },
})
```

| Field                                         | Value                                                                                                                                                                                                                                   |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `phase`, `kind`                               | `"start"`, `"end"` or `"error"`; `"query"`, `"execute"` or `"transaction"`                                                                                                                                                              |
| `sql`, `params`, `sensitiveParams`            | the text sent, the **raw** values, the positions of the sensitive ones                                                                                                                                                                  |
| `engine`                                      | `"pg"`, `"mysql"`, `"mariadb"`, `"sqlite"` or `"mssql"`                                                                                                                                                                                 |
| `target`                                      | `"primary"` or `"replica:0"`, only on an instance of [`withReplicas()`](./running-queries.md#read-replicas)                                                                                                                             |
| `operation`, `table`, `tables`                | `SELECT`, `INSERT`, `BEGIN`, ... (`COPY` for a `db.copyInto()` that uses one); the first table; each table once. Read from the query, so raw SQL has no `operation`                                                                     |
| `id`, `txId`, `depth`, `attempt`              | the call; the call of its BEGIN; 0 outside a transaction and one more per level; which run of the transaction, from 1 (see [Retry](./transactions.md#retry))                                                                            |
| `txPhase`                                     | on a transaction event: `"begin"`, `"commit"` or `"rollback"`; `"after-commit"` or `"after-rollback"` on the `error` event of a [callback](./transactions.md#after-the-outcome) that threw, which has no start event and an empty `sql` |
| `context`                                     | what [`db.withContext()`](./plugins.md#request-context) was given                                                                                                                                                                       |
| `label`, `crossTenantReason`                  | from `.label()` and `.crossTenant()`                                                                                                                                                                                                    |
| `durationMs`, `rowCount`, `affected`, `error` | on the end or error event                                                                                                                                                                                                               |

What a listener throws or rejects with goes to `onQueryError` and never reaches the query. Without `onQueryError` it is printed once per listener.

A histogram of query times, with the names of the OpenTelemetry database conventions:

```ts
import type { OnQueryListener } from "sumak"

interface Histogram {
  record: (seconds: number, attributes: Record<string, string>) => void
}

function queryMetrics(duration: Histogram): OnQueryListener {
  return (event) => {
    if (event.phase === "start" || event.kind === "transaction") return
    const attributes: Record<string, string> = { "db.system.name": "postgresql" }
    if (event.operation) attributes["db.operation.name"] = event.operation
    if (event.tables.length === 1) attributes["db.collection.name"] = event.tables[0]!
    if (event.phase === "error") {
      attributes["error.type"] = event.error instanceof Error ? event.error.name : "_OTHER"
    }
    duration.record(event.durationMs / 1000, attributes)
  }
}
```

## Labels

`.label(name)` names a statement in its events, and the run option `{ label }` wins over it. `sqlComments: true` also sends the label to the database:

```ts norun
const byId = db
  .selectFrom("users")
  .select("id")
  .where(({ users }) => users.id.eq(1))
  .label("users.byId")

await byId.many()
// with sqlComments: /* label=users.byId */ SELECT "id" FROM "users" WHERE ("id" = $1)
await byId.many({ label: "GET /users:id" })
```

A label is 1 to 128 characters of `A-Z a-z 0-9 space _ . : / -`, else `InvalidArgumentError`. `.toSQL()` does not show the comment.

With `sqlComments` each label makes a new statement text, so use a fixed name from the code, never a value of the request:

- **SQL Server** caches a plan for each text. The same query under ten labels takes ten plans.
- **A prepared statement** has a name for each text, so each label takes a slot of the driver's cache.
- **`pg_stat_statements`** ignores the comment: it puts all labels of a query into one row and shows the text it saw first. It cannot split the statistics by label; the events can.

## Logging and sensitive columns

`log: true` prints one line per statement, `log: "errors"` only the failed ones. Parameters print as their types, and a database error as its name or code, because its message can hold values:

```text
SELECT "id" FROM "users" WHERE ("id" = $1) -- $1=<number> (1.42ms)
```

A function gets every event, redacted the same way. A warning for slow queries:

```ts norun
import { sumak } from "sumak"
import { pgDialect } from "sumak/pg"

const db = sumak({
  dialect: pgDialect(),
  driver,
  schema,
  log: (event) => {
    if (event.phase === "end" && event.durationMs > 200) {
      console.warn("slow query", event.durationMs, event.sql, event.params)
    }
  },
})
```

The function runs in the async context of the query, so an `AsyncLocalStorage` with the request id can be read in it.

`debugLogger` and `createOtelListener` take `params`: `"redact"`, `"show"` or `(value, index) => unknown`. A column declared `text().sensitive()` prints `<redacted>` under every setting; with one such column in the schema, so does every value that is not tied to another column, such as those of raw SQL. `.sensitive()` does not hide rows; that is [`dataMasking`](./plugins.md#datamasking).

## OpenTelemetry

`createOtelListener` from `sumak/otel` turns the events into spans:

```ts
import { context, trace } from "@opentelemetry/api"
import { createOtelListener } from "sumak/otel"

const onQuery = createOtelListener({
  tracer: trace.getTracer("app"),
  api: { context, trace },
  namespace: "app|public",
  attributes: { "server.address": "db.internal" },
})
```

A statement is a CLIENT span named like `SELECT users`, with the attributes of the OpenTelemetry database conventions. A transaction is an INTERNAL span; with `api` its statements are its children. `includeSql: true` adds the SQL text and `params` the parameters. With [read replicas](./running-queries.md#read-replicas) the attribute `db.sumak.target` names the server.
