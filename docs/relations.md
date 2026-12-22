# Relations

<!-- docs:use getting-started#instances -->

The examples use the schema and `db` of [Getting started](./getting-started.md#quick-start).

`relations` in `defineSchema` says how the tables belong together, and `.with()` reads the related rows in the same statement.

```ts
import { defineSchema, integer, serial, sumak, text } from "sumak"
import { pgDialect } from "sumak/pg"

const schema = defineSchema({
  tables: {
    users: { id: serial().primaryKey(), name: text().notNull() },
    posts: { id: serial().primaryKey(), userId: integer().notNull(), title: text().notNull() },
  },
  relations: (r) => ({
    users: { posts: r.many("posts", { from: "id", to: "userId" }) },
    posts: { author: r.one("users", { from: "userId", to: "id" }) },
  }),
})
const db = sumak({ dialect: pgDialect(), schema })

// { name: string; posts: { id: number; title: string }[] }[]
db.selectFrom("users")
  .select("name")
  .with({ posts: { select: ["id", "title"] } })
  .toSQL()
// SELECT "name", (SELECT coalesce(json_agg("sumak_r"), '[]') FROM (SELECT "id", "title" FROM "posts" WHERE ("userId" = "users"."id")) AS "sumak_t" CROSS JOIN LATERAL (SELECT "sumak_t"."id", "sumak_t"."title") AS "sumak_r") AS "posts" FROM "users"

// The last three posts of each user, with their author
db.selectFrom("users")
  .select("name")
  .with({
    posts: {
      select: ["title"],
      where: ({ posts }) => posts.title.neq(""),
      orderBy: ({ posts }) => posts.id.desc(),
      limit: 3,
      with: { author: true },
    },
  })
```

- It is one statement on every database, to any depth. `true` reads every column.
- `many()` gives an array, `[]` for no rows, and takes `select`, `where`, `orderBy`, `limit` (per parent row) and `with`. `one()` gives the row or `null`, also over a NOT NULL foreign key, because a plugin can filter the row out; it takes `select`, `where` and `with`.
- `from` and `to` are column keys, or lists of the same length for a composite key. The `to` of a `one()` is the primary key or a unique key of the table.
- A relation creates no foreign key, and a migration does not see it. Many to many goes through the join table with two levels of `with`.
- `multiTenant`, `softDelete` and `caslAuthz` filter the related tables too. `.with("name", query)` still adds a CTE.

## Nested rows by hand

`jsonArrayFrom(query)` and `jsonObjectFrom(query)` are the same thing for any query. `jsonObjectFrom` gives the first row or `null`.

```ts
import { jsonArrayFrom } from "sumak"

db.selectFrom("users").select(({ users }) => ({
  id: users.id,
  posts: jsonArrayFrom(
    db
      .selectFrom("posts")
      .select("id", "title")
      .where(({ posts }) => posts.userId.eq(users.id)),
  ),
}))
```

- A nested value has the type and the value of a flat select: dates, bigints and numerics are decoded by their column.
- It is allowed only as an item of a select list. The nested query cannot use `distinct`, `distinctOn` or a set operation, nor, on MariaDB, grouping, an aggregate, a window function or a CTE.
