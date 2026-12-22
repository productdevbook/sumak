# sumak

A type-safe SQL query builder for TypeScript. It has no dependencies, runs on Node, Bun, Deno and Cloudflare Workers, and prints the SQL of PostgreSQL, MySQL, MariaDB, SQLite and SQL Server.

<!-- docs:use getting-started#instances -->

```ts
db.selectFrom("users")
  .select("id", "name")
  .where(({ users }) => users.age.gte(18))
  .toSQL()
// SELECT "id", "name" FROM "users" WHERE ("age" >= $1)
// params: [18]
```

- [Getting started](./getting-started.md): a schema, an instance and the first queries.
- [Data types per dialect](./data-types.md): what each column factory prints and reads.
- [Relations](./relations.md): related rows in one statement.
- [Dynamic filters](./dynamic-filters.md): clauses that depend on the request.
- [Compiled queries](./compiled-queries.md): build a query once and execute it many times.
- [Testing](./testing.md): a database per test run, and a transaction around each test.
- [Dialect matrix](./dialect-matrix.md), [import map](./import-map.md) and [error table](./errors.md#error-model): the reference.

The [migration guide](../MIGRATION.md) has every breaking change, and [`examples/`](../examples) has complete applications.
