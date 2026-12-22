# multiTenant

<!-- docs:use plugins#plugins -->

The examples use the schema of [Plugins](./plugins.md).

A listed table is filtered wherever it occurs in a statement, or compilation throws. `tenantId` is a value or a function. A function is called for every statement, and for every call of a compiled query: use one for per-request resolution. A tenant id of `undefined` or `null` throws `RowScopeError`; it is never bound as a value.

```ts
import { sumak, multiTenant } from "sumak"
import { pgDialect } from "sumak/pg"

let currentTenantId = 7

const db = sumak({
  dialect: pgDialect(),
  schema,
  plugins: [multiTenant({ tables: ["users", "posts"], tenantId: () => currentTenantId })],
})

db.selectFrom("users").select("id").toSQL()
// SELECT "id" FROM "users" WHERE ("tenant_id" = $1)
// params: [7]

// The type asks for tenant_id (the column is NOT NULL); it must be the current tenant.
db.insertInto("users").values({ name: "Alice", tenant_id: 7 }).toSQL()
// INSERT INTO "users" ("name", "tenant_id") VALUES ($1, $2)
// params: ["Alice",7]
```

An insert that leaves the column out gets it added, which is what you want when the column has a default and so is optional in the type. Options: `column` (default `"tenant_id"`) and `strict` (default `false`).

**Where the filter goes**

- **FROM and every JOIN, independently.** A listed table is scoped even when it is joined to an unlisted one. INNER and LEFT joins get the predicate in `ON`. RIGHT, FULL and CROSS joins, and a FROM that a RIGHT or FULL join preserves, use a derived table: `(SELECT * FROM "t" WHERE "t"."tenant_id" = $1) AS "t"`.
- **UPDATE … FROM / joins, DELETE … USING / joins.** The target and every listed table are filtered.
- **INSERT.** The tenant column is added, also to `INSERT … SELECT` and `DEFAULT VALUES`. `INSERT … SELECT` needs a column list.
- **Upsert.** `ON CONFLICT DO UPDATE` and `ON DUPLICATE KEY UPDATE` change only the tenant's own rows, and their update cannot assign the tenant column.
- **MERGE.** A listed source is filtered before matching. A listed target gets the predicate in `ON`, and `WHEN NOT MATCHED BY SOURCE` branches carry it too. An update branch cannot assign the tenant column; an insert branch writes the current id.

```ts
import { sumak, multiTenant } from "sumak"
import { pgDialect } from "sumak/pg"

const db = sumak({
  dialect: pgDialect(),
  schema,
  plugins: [multiTenant({ tables: ["users", "posts"], tenantId: 7 })],
})

// RIGHT JOIN: both sides become filtered derived tables
db.selectFrom("users")
  .rightJoin("posts", ({ users, posts }) => posts.authorId.eq(users.id))
  .select(({ users, posts }) => ({ name: users.name, title: posts.title }))
  .toSQL()
// SELECT "users"."name" AS "name", "posts"."title" AS "title" FROM (SELECT * FROM "users" WHERE ("users"."tenant_id" = $1)) AS "users" RIGHT JOIN (SELECT * FROM "posts" WHERE ("posts"."tenant_id" = $2)) AS "posts" ON ("posts"."authorId" = "users"."id")
// params: [7,7]
```

**`RowScopeError`** is thrown at compile time when:

- a value written to the tenant column (INSERT, `UPDATE SET`, MERGE insert) is not the current tenant id;
- an upsert's update (`DO UPDATE SET`, `ON DUPLICATE KEY UPDATE`) or a MERGE update assigns the tenant column;
- `tenantId` is `undefined` or `null`;
- the statement is `INSERT OR REPLACE` on a listed table;
- `INSERT … SELECT *`, or a SELECT whose column count differs from the insert columns, targets a listed table;
- an INSERT has no column list;
- a listed `UPDATE … FROM` / `DELETE … USING` table is followed by a RIGHT or FULL join;
- the query selects from or joins a [view](#views-and-row-scoping) that reads a listed table and is itself neither listed nor accepted.

It has `plugin`, `table` and `reason` fields and extends `SecurityError`.

<!-- docs:setup
import { multiTenant, sumak } from "sumak"
import { pgDialect } from "sumak/pg"

const db = sumak({
  dialect: pgDialect(),
  schema,
  plugins: [multiTenant({ tables: ["users", "posts"], tenantId: 7 })],
})
-->

```ts norun
import { RowScopeError } from "sumak"

try {
  db.insertInto("users").values({ name: "Mallory", tenant_id: 8 }).toSQL() // another tenant's id
} catch (error) {
  if (error instanceof RowScopeError) console.error(error.plugin, error.table, error.reason)
}
```

The tenant predicate does not count as a WHERE. An `update(...).set(...)` or `deleteFrom(...)` without its own filter throws, and `.allRows()` writes every row of the current tenant, no more.

**Strict mode.** With `strict: true`, a SELECT that mixes a listed table and an unlisted one throws `CrossTenantJoinError`, whichever of the two is in FROM and whichever is joined. Opt out for one query with `.crossTenant({ reason })`; the listed tables stay filtered. Without `strict`, an unlisted table in the same query is not filtered, so leave it unlisted only if it holds shared data.

```ts
import { sumak, multiTenant } from "sumak"
import { pgDialect } from "sumak/pg"

const db = sumak({
  dialect: pgDialect(),
  schema,
  plugins: [multiTenant({ tables: ["orders"], tenantId: 1, strict: true })],
})

db.selectFrom("orders")
  .leftJoin("currency_rates", ({ orders, currency_rates }) =>
    orders.currency.eq(currency_rates.code),
  )
  .select("id")
  .crossTenant({ reason: "currency_rates is global reference data" })
  .toSQL()
// SELECT "id" FROM "orders" LEFT JOIN "currency_rates" ON ("orders"."currency" = "currency_rates"."code") WHERE ("orders"."tenant_id" = $1)
// params: [1]
```

Without `.crossTenant(...)` that query throws `CrossTenantJoinError`.

**Not covered:** raw SQL (`db.raw`, `sql`), and graph-table sources. A table reached through them is not filtered.

## Views and row scoping

A view is a stored query, and the database runs it without the plugin. When a query selects from or joins a `defineSchema` view whose query reads a scoped table (directly, or through other views), the view would return every tenant's rows, so compilation throws `RowScopeError`. Decide per view:

- **List the view in `tables`.** It must have the tenant column; it is then filtered like a table.
- **Accept it with `unscopedViews`** when it holds data that is not tenant data, or you filter it yourself.

<!-- docs:setup
const currentTenantId = 7
-->

```ts
import { multiTenant, sumak } from "sumak"
import { pgDialect } from "sumak/pg"

const db = sumak({
  dialect: pgDialect(),
  schema,
  plugins: [
    multiTenant({
      tables: ["users", "activeUsers"], // the view has a tenant_id column
      tenantId: () => currentTenantId,
      unscopedViews: ["publicStats"], // reads users, but only aggregates
    }),
  ],
})
```

The same applies to `caslAuthz`: list the view where you list its tables (`subjects`), or name it in `unscopedViews`.
