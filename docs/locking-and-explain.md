# Row locking and EXPLAIN

<!-- docs:use getting-started#instances -->

The examples use the schema and `db` of [Getting started](./getting-started.md#quick-start).

## Row Locking

```ts
db.selectFrom("users")
  .select("id")
  .where(({ users }) => users.id.eq(1))
  .lock({ mode: "update", skipLocked: true })
  .toSQL()
// SELECT "id" FROM "users" WHERE ("id" = $1) FOR UPDATE SKIP LOCKED
// params: [1]
```

`mode` is `"update"`, `"share"`, `"no_key_update"` or `"key_share"`. `skipLocked` and `noWait` are exclusive; `of` names the tables to lock. A lock lasts until its transaction ends, so use it in `db.transaction()`.

SQL Server has `"update"` and `"share"` as table hints: `FROM [users] WITH (UPDLOCK, ROWLOCK, READPAST)` for the query above. A lock on a derived table, on the nullable side of an outer join, or with DISTINCT, grouping or a set operation throws there. SQL Server, MySQL and MariaDB lock every row the plan reads: index the columns you filter and order by. SQLite has no row locks.

## EXPLAIN

```ts
db.selectFrom("users").select("id").explain().toSQL()
// EXPLAIN SELECT "id" FROM "users"

db.selectFrom("users").select("id").explain({ analyze: true }).toSQL()
// EXPLAIN ANALYZE SELECT "id" FROM "users"

db.selectFrom("users").select("id").explain({ format: "JSON" }).toSQL()
// EXPLAIN (FORMAT JSON) SELECT "id" FROM "users"
```

`explain` is on SELECT, INSERT, UPDATE, DELETE and MERGE builders.
