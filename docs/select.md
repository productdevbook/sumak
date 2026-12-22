# SELECT

<!-- docs:use getting-started#instances -->

The examples use the schema and `db` of [Getting started](./getting-started.md#quick-start).

```ts
import { val } from "sumak"
import { upper } from "sumak/pg"

// Columns by name
db.selectFrom("users").select("id", "name").toSQL()
// SELECT "id", "name" FROM "users"

// Every column
db.selectFrom("users").selectAll().toSQL()
// SELECT * FROM "users"

// Output names, computed columns and functions: an object, with or without the tables
db.selectFrom("users")
  .select(({ users }) => ({ id: users.id, shout: upper(users.name) }))
  .toSQL()
// SELECT "id" AS "id", UPPER("name") AS "shout" FROM "users"

// DISTINCT, ORDER BY, LIMIT, OFFSET
db.selectFrom("users").select("name").distinct().orderBy("name").limit(10).offset(20).toSQL()
// SELECT DISTINCT "name" FROM "users" ORDER BY "name" ASC LIMIT $1 OFFSET $2
// params: [10,20]

// Every column but some, in schema order
db.selectFrom("posts").selectAllExcept("published", "views").toSQL()
// SELECT "id", "userId", "title" FROM "posts"

// Without FROM
db.select(() => ({ one: val(1) })).toSQL()
// SELECT $1::int4 AS "one"
// params: [1]
```

`limit` and `offset` take a non-negative safe integer or a `placeholder()`. Both are bound, so every page has one SQL text. `-1`, `1.5`, `NaN` and a string throw `InvalidArgumentError`, so a page size from user input has to be checked before it gets here; a placeholder is checked at each call. SQL Server needs an `orderBy()` for an offset, 0 included. Window frame offsets follow the same rule.

`selectAllExcept` comes before a join and needs a table, not a view, a CTE or a derived table. On PostgreSQL a bound number, boolean or `Date` in a select list gets a cast, so it comes back as its own type and not as text.

## The scope

Every callback (`where`, `select`, `orderBy`, `having`, the `on` of a join) receives the tables in the query as an object, keyed by name or alias. This holds for one table as well, so a query keeps its shape when a join is added later.

```ts
db.selectFrom("users", "u")
  .select(({ u }) => ({ id: u.id, name: u.name }))
  .where(({ u }) => u.active.eq(true))
  .orderBy(({ u }) => u.name)
  .toSQL()
// SELECT "id" AS "id", "name" AS "name" FROM "users" AS "u" WHERE ("active" = $1) ORDER BY "name" ASC
// params: [true]
```

The row starts empty and holds exactly what you select. Names given to `select("a", "b")` must be unique in scope; `selectAll()` over tables that share a column name is a type error, so use `selectAll("posts")` or name the columns. A bare column name in a query with several tables is qualified for you when the query is built, also for a `where` written before the join.

```ts
const query = db
  .selectFrom("users")
  .innerJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
  .select(({ users, posts }) => ({ author: users.name, title: posts.title }))
// rows: { author: string; title: string }[]
query.toSQL()
// SELECT "users"."name" AS "author", "posts"."title" AS "title" FROM "users" INNER JOIN "posts" ON ("posts"."userId" = "users"."id")
```

`select("id")` in that query would be a type error: `id` exists in both tables. Name the table instead.

## WHERE and HAVING

`where`, `orWhere` and `having` take a callback or an expression. Several `where` calls are joined with AND. A `where` callback that returns nothing throws an `InvalidArgumentError` that names the missing `return`.

```ts
db.selectFrom("users")
  .select("id")
  .where(({ users }) => users.age.gt(18))
  .where(({ users }) => users.active.eq(true))
  .orWhere(({ users }) => users.name.like("a%"))
  .toSQL()
// SELECT "id" FROM "users" WHERE ((("age" > $1) AND ("active" = $2)) OR ("name" LIKE $3))
// params: [18,true,"a%"]
```

Comparing with `null` never matches in SQL, so `eq(null)` is a type error and throws at runtime. Use `isNull()`:

```ts norun
db.selectFrom("users")
  .select("id")
  // @ts-expect-error eq() does not take null
  .where(({ users }) => users.age.eq(null))
  .toSQL()
```

## GROUP BY, ORDER BY

```ts
import { count, sum } from "sumak/pg"

db.selectFrom("posts")
  .select(({ posts }) => ({ userId: posts.userId, n: count(), views: sum(posts.views) }))
  .groupBy("userId")
  .having(() => count().gt(1))
  .orderBy("n", "DESC")
  .toSQL()
// SELECT "userId" AS "userId", COUNT(*) AS "n", SUM("views") AS "views" FROM "posts" GROUP BY "userId" HAVING (COUNT(*) > $1) ORDER BY "n" DESC
// params: [1]

// Expressions, several keys, NULLS FIRST / LAST
db.selectFrom("users")
  .select("id")
  .orderBy(({ users }) => [users.age.desc().nullsLast(), users.id])
  .toSQL()
// SELECT "id" FROM "users" ORDER BY "age" DESC NULLS LAST, "id" ASC
```

`nullsFirst()` and `nullsLast()` work on every database. MySQL, MariaDB and SQL Server have no such clause, so sumak adds a sort key there and writes the expression twice: it has to be a column or a deterministic expression.

## DISTINCT ON and ties

```ts
// The most viewed post of each user
db.selectFrom("posts")
  .select("userId", "title")
  .distinctOn("userId")
  .orderBy("userId")
  .orderBy("views", "DESC")
  .toSQL()
// SELECT DISTINCT ON ("userId") "userId", "title" FROM "posts" ORDER BY "userId" ASC, "views" DESC

// The ten most viewed, and every post as viewed as the tenth
db.selectFrom("posts").select("id").orderBy("views", "DESC").limit(10, { withTies: true }).toSQL()
// SELECT "id" FROM "posts" ORDER BY "views" DESC FETCH FIRST $1 ROWS WITH TIES
// params: [10]
```

Both work on every database: where the clause is missing, sumak prints a derived table with `ROW_NUMBER()` or `RANK()`.

- `distinctOn` outside PostgreSQL needs an `orderBy()` that starts with all its keys, and refuses `selectAll()`, a lock and a set operation.
- `withTies` needs `orderBy()` and refuses `lock()`. MySQL and SQLite also refuse `offset()`, `distinct()`, `selectAll()` and a set operation, SQL Server `offset()` and a set operation.

## Counting

```ts norun
await db.count("users") // number
await db.count("users", ({ users }) => users.active.eq(true))
await db.selectFrom("users").select("name").distinct().count()
```

`count()` of a query counts the rows the query returns, so it keeps `limit()` and `offset()`; for the total of a paged list use [`paginate`](./pagination.md#pagination). `toCountSQL()` is the statement without running it.

```ts
db.toCountSQL("users", ({ users }) => users.active.eq(true))
// SELECT COUNT(*) AS "count" FROM "users" WHERE ("active" = $1)
// params: [true]
```

## ROLLUP, CUBE and GROUPING SETS

`rollup`, `cube` and `groupingSets` go in `groupBy`. `grouping(column)` is 1 on a subtotal row where the column was rolled up and 0 on a row that has its value. Each database has its own forms, so they are imported from the dialect entry:

|                | PostgreSQL | MySQL | SQLite | SQL Server |
| -------------- | :--------: | :---: | :----: | :--------: |
| `rollup`       |    yes     |  yes  |   no   |    yes     |
| `cube`         |    yes     |  no   |   no   |    yes     |
| `groupingSets` |    yes     |  no   |   no   |    yes     |
| `grouping`     |    yes     |  yes  |   no   |    yes     |

```ts
import { count, grouping, rollup } from "sumak/pg"

db.selectFrom("posts")
  .select(({ posts }) => ({ userId: posts.userId, n: count(), subtotal: grouping(posts.userId) }))
  .groupBy(({ posts }) => rollup(posts.userId))
  .toSQL()
// SELECT "userId" AS "userId", COUNT(*) AS "n", GROUPING("userId") AS "subtotal" FROM "posts" GROUP BY ROLLUP ("userId")
```

MySQL has `WITH ROLLUP` instead, and it can be the only GROUP BY item:

```ts
import { count, rollup } from "sumak/mysql"

mysqlDb
  .selectFrom("posts")
  .select(({ posts }) => ({ userId: posts.userId, n: count() }))
  .groupBy(({ posts }) => rollup(posts.userId))
  .toSQL()
// SELECT `userId` AS `userId`, COUNT(*) AS `n` FROM `posts` GROUP BY `userId` WITH ROLLUP
```

SQLite has none of the three. `sumak/sqlite` does not export them, and a query that reaches the printer with one throws.

## Index hints and samples

A hint is printed for its own database only, so one query can carry hints for several:

```ts
db.selectFrom("posts", { hints: { mysql: { useIndex: ["idx_a"] }, mssql: { table: ["NOLOCK"] } } })
  .select("id")
  .option({ mssql: ["RECOMPILE"] })
  .toSQL()
// SELECT "id" FROM "posts"
// MySQL:      SELECT `id` FROM `posts` USE INDEX (`idx_a`)
// SQL Server: SELECT [id] FROM [posts] WITH (NOLOCK) OPTION (RECOMPILE)

db.tableSample("posts", { method: "bernoulli", percent: 1, seed: 42 }).select("id").toSQL()
// SELECT "id" FROM "posts" TABLESAMPLE BERNOULLI (1) REPEATABLE (42)
```

- MySQL: `useIndex`, `forceIndex`, `ignoreIndex`. SQL Server: `table` (a closed list) and `index`. SQLite: `indexedBy` or `notIndexed: true`. The hint types are experimental.
- `option()` is for the whole statement: call it last on a set operation, not on an operand.
- `tableSample` is PostgreSQL and SQL Server. SQL Server has the method `"system"` only.
