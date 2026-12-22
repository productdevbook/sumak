# Subqueries, set operations and CTEs

<!-- docs:use getting-started#instances -->

The examples use the schema and `db` of [Getting started](./getting-started.md#quick-start).

## Subqueries

### EXISTS / NOT EXISTS

```ts
import { exists, notExists } from "sumak"

db.selectFrom("users")
  .select("id")
  .where(({ users }) =>
    exists(
      db
        .selectFrom("posts")
        .select("id")
        .where(({ posts }) => posts.userId.eq(users.id)),
    ),
  )
  .toSQL()
// SELECT "id" FROM "users" WHERE (EXISTS (SELECT "id" FROM "posts" WHERE ("userId" = "users"."id")))

db.selectFrom("users")
  .select("id")
  .where(({ users }) =>
    notExists(
      db
        .selectFrom("posts")
        .select("id")
        .where(({ posts }) => posts.userId.eq(users.id)),
    ),
  )
  .toSQL()
// SELECT "id" FROM "users" WHERE (NOT EXISTS (SELECT "id" FROM "posts" WHERE ("userId" = "users"."id")))
```

An inner query may read the tables of the outer one, as `users` above.

### IN subquery

The subquery selects one column of the same type.

```ts
db.selectFrom("users")
  .select("id")
  .where(({ users }) => users.id.in(db.selectFrom("posts").select("userId")))
  .toSQL()
// SELECT "id" FROM "users" WHERE ("id" IN (SELECT "userId" FROM "posts"))
```

### Scalar subquery

`scalar(query)` is a one-column SELECT used as a value. It is nullable.

```ts
import { scalar } from "sumak"
import { count } from "sumak/pg"

db.selectFrom("users")
  .select(({ users }) => ({
    id: users.id,
    posts: scalar(
      db
        .selectFrom("posts")
        .select({ n: count() })
        .where(({ posts }) => posts.userId.eq(users.id)),
    ),
  }))
  .toSQL()
// SELECT "id" AS "id", (SELECT COUNT(*) AS "n" FROM "posts" WHERE ("userId" = "users"."id")) AS "posts" FROM "users"
```

### Derived tables (subquery in FROM)

`.as(alias)` turns a query into a source for `selectFrom` and the joins.

```ts
const popular = db
  .selectFrom("posts")
  .select("userId", "views")
  .where(({ posts }) => posts.views.gt(100))
  .as("popular")

db.selectFrom(popular).select("userId").toSQL()
// SELECT "userId" FROM (SELECT "userId", "views" FROM "posts" WHERE ("views" > $1)) AS "popular"
// params: [100]
```

## Set Operations

`union`, `unionAll`, `intersect`, `intersectAll`, `except`, `exceptAll`. The two queries must select the same columns; a mismatch is a type error.

```ts
db.selectFrom("users")
  .select("id")
  .union(db.selectFrom("posts").select(({ posts }) => ({ id: posts.userId })))
  .toSQL()
// SELECT "id" FROM "users" UNION SELECT "userId" AS "id" FROM "posts"
```

A chain keeps the grouping you wrote. `a.union(b).intersect(c)` is `(a UNION b) INTERSECT c`, and the printer adds parentheses where the operator changes, because SQL reads a bare `INTERSECT` before `UNION`:

```ts
db.selectFrom("users")
  .select("id")
  .union(db.selectFrom("posts").select(({ posts }) => ({ id: posts.userId })))
  .intersect(db.selectFrom("users").select("id"))
  .toSQL()
// (SELECT "id" FROM "users" UNION SELECT "userId" AS "id" FROM "posts") INTERSECT SELECT "id" FROM "users"
```

SQLite refuses parenthesised operands, so there the left side is a derived table: `SELECT * FROM (… UNION …) INTERSECT …`.

- An operand with its own `WITH` prints valid SQL: its CTEs move into the leading `WITH`. Two operands that define one name differently, or a moved name that would hide a table another operand reads, throw.
- `intersectAll` and `exceptAll` are typed for PostgreSQL and MySQL only, and the printer refuses them elsewhere.
- SQL Server refuses an operand that has `ORDER BY` without `TOP` or `OFFSET`. Order the whole result instead.

## CTEs (WITH)

`db.with(name, query)` makes the CTE a typed source. `withRecursive(name, seed, step)` takes the seed query and a step that selects from the CTE itself.

```ts
db.with(
  "active",
  db
    .selectFrom("users")
    .select("id", "name")
    .where(({ users }) => users.active.eq(true)),
)
  .selectFrom("active")
  .select("name")
  .toSQL()
// WITH "active" AS (SELECT "id", "name" FROM "users" WHERE ("active" = $1)) SELECT "name" FROM "active"
// params: [true]

db.withRecursive(
  "chain",
  db
    .selectFrom("users")
    .select(({ users }) => ({ id: users.id }))
    .where(({ users }) => users.id.eq(1)),
  (q) =>
    q
      .selectFrom("users")
      .innerJoin("chain", ({ users, chain }) => users.managerId.eq(chain.id))
      .select(({ users }) => ({ id: users.id })),
)
  .selectFrom("chain")
  .select("id")
  .toSQL()
// WITH RECURSIVE "chain" AS (SELECT "id" AS "id" FROM "users" WHERE ("id" = $1) UNION ALL SELECT "users"."id" AS "id" FROM "users" INNER JOIN "chain" ON ("users"."managerId" = "chain"."id")) SELECT "id" FROM "chain"
// params: [1]
```

The last argument of `with` takes `materialized` and `columns`, that of `withRecursive` also `search` and `cycle`:

```ts
db.with(
  "active",
  db
    .selectFrom("users")
    .select("id")
    .where(({ users }) => users.active.eq(true)),
  { materialized: true, columns: ["id"] },
)
  .selectFrom("active")
  .select("id")
  .toSQL()
// WITH "active" ("id") AS MATERIALIZED (SELECT "id" FROM "users" WHERE ("active" = $1)) SELECT "id" FROM "active"
// params: [true]

db.withRecursive(
  "chain",
  db.selectFrom("users").select("id"),
  (q) =>
    q
      .selectFrom("users")
      .innerJoin("chain", ({ users, chain }) => users.managerId.eq(chain.id))
      .select(({ users }) => ({ id: users.id })),
  {
    search: { by: ["id"], order: "depth", set: "ord" },
    cycle: { columns: ["id"], set: "is_cycle", using: "path" },
  },
)
  .selectFrom("chain")
  .select("id", "is_cycle")
  .orderBy("ord")
  .toSQL()
// WITH RECURSIVE "chain" AS (SELECT "id" FROM "users" UNION ALL SELECT "users"."id" AS "id" FROM "users" INNER JOIN "chain" ON ("users"."managerId" = "chain"."id")) SEARCH DEPTH FIRST BY "id" SET "ord" CYCLE "id" SET "is_cycle" USING "path" SELECT "id", "is_cycle" FROM "chain" ORDER BY "ord" ASC
```

- `materialized` is PostgreSQL and SQLite; `false` prints `NOT MATERIALIZED`. `search` and `cycle` are PostgreSQL only.
- `columns` is a check, not a rename: it has to be the columns the query returns, in order.
