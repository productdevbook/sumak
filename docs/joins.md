# Joins

<!-- docs:use getting-started#instances -->

The examples use the schema and `db` of [Getting started](./getting-started.md#quick-start).

The `on` callback sees the tables so far plus the one being joined. `innerJoin`, `leftJoin`, `rightJoin`, `fullJoin` and `crossJoin` exist. **The table on the null-extended side of an outer join is typed nullable** in everything after it.

```ts
// LEFT JOIN: posts.title is string | null afterwards
db.selectFrom("users")
  .leftJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
  .select(({ users, posts }) => ({ name: users.name, title: posts.title }))
  .toSQL()
// SELECT "users"."name" AS "name", "posts"."title" AS "title" FROM "users" LEFT JOIN "posts" ON ("posts"."userId" = "users"."id")
```

An alias is a second argument. Joining a table twice (a self join) needs one:

```ts
db.selectFrom("users", "employee")
  .leftJoin("users", "manager", ({ employee, manager }) => manager.id.eq(employee.managerId))
  .select(({ employee, manager }) => ({ employee: employee.name, manager: manager.name }))
  .toSQL()
// SELECT "employee"."name" AS "employee", "manager"."name" AS "manager" FROM "users" AS "employee" LEFT JOIN "users" AS "manager" ON ("manager"."id" = "employee"."managerId")
```

Joining a name that is already in the query throws and says to pass an alias. A derived table, a `values()` source or a CTE is joined like a table; a lateral join may also read the tables before it.

```ts
const recent = db
  .selectFrom("posts")
  .select("userId", "title")
  .where(({ posts }) => posts.published.eq(true))
  .as("recent")

db.selectFrom("users")
  .innerJoin(recent, ({ users, recent }) => recent.userId.eq(users.id))
  .select(({ users, recent }) => ({ name: users.name, title: recent.title }))
  .toSQL()
// SELECT "users"."name" AS "name", "recent"."title" AS "title" FROM "users" INNER JOIN (SELECT "userId", "title" FROM "posts" WHERE ("published" = $1)) AS "recent" ON ("recent"."userId" = "users"."id")
// params: [true]
```

## Lateral joins

`innerJoinLateral`, `leftJoinLateral` and `crossJoinLateral` take a callback that returns the source. The condition is optional.

```ts
db.selectFrom("users")
  .leftJoinLateral(({ users }) =>
    db
      .selectFrom("posts")
      .select("title")
      .where(({ posts }) => posts.userId.eq(users.id))
      .orderBy("views", "DESC")
      .limit(1)
      .as("top"),
  )
  .select("name", "title")
  .toSQL()
// SELECT "name", "title" FROM "users" LEFT JOIN LATERAL (SELECT "title" FROM "posts" WHERE ("userId" = "users"."id") ORDER BY "views" DESC LIMIT $1) AS "top" ON TRUE
// params: [1]
```

PostgreSQL and MySQL have `LATERAL`. SQL Server prints `CROSS APPLY` and `OUTER APPLY`, which have no ON: put the condition in the subquery's WHERE. A lateral subquery throws on MariaDB and SQLite; a table function works there.

## Table functions

A function that returns rows is a source once it is named with `.as()`.

| Function                             | PostgreSQL             | MySQL, MariaDB | SQLite      | SQL Server               |
| ------------------------------------ | ---------------------- | -------------- | ----------- | ------------------------ |
| `generateSeries(start, stop, step?)` | `generate_series`      | no             | no          | `GENERATE_SERIES` (2022) |
| `unnest(array)`                      | `unnest`               | no             | no          | no                       |
| `jsonElements(json, { type })`       | `jsonb_array_elements` | `JSON_TABLE`   | `json_each` | `OPENJSON`               |
| `jsonEntries(json)`                  | `jsonb_each`           | no             | `json_each` | `OPENJSON`               |
| `stringSplit(text, separator)`       | `string_to_table`      | no             | no          | `STRING_SPLIT`           |

```ts
import { generateSeries, jsonElements } from "sumak/pg"

db.selectFrom(generateSeries(1, 10).as("d", ["n"]))
  .select("n")
  .toSQL()
// SELECT "n" FROM generate_series(CAST($1 AS int4), CAST($2 AS int4)) AS "d"("n")
// params: [1,10]

db.selectFrom("users")
  .crossJoinLateral(({ users }) => jsonElements(users.meta.at("tags"), { type: "text" }).as("tag"))
  .select("name", "value")
  .toSQL()
// SELECT "name", "tag"."value" FROM "users" CROSS JOIN LATERAL jsonb_array_elements_text(CAST("users"."meta"->'tags' AS jsonb)) AS "tag"("value")
```

- `type` is `"text"`, `"integer"`, `"number"` or `"json"`. `"integer"` has 32 bits. An object or a list read as `"text"` is its JSON text on PostgreSQL and SQLite and NULL on the others.
- `stringSplit` on SQL Server takes one character and returns the parts in no order.
- Row-scoping plugins do not filter a function; they filter the tables around it and the subqueries in its arguments.
