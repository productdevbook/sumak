# Pagination

<!-- docs:use getting-started#instances -->

The examples use the schema and `db` of [Getting started](./getting-started.md#quick-start).

## By page number

```ts norun
const { rows, total, pageCount } = await db
  .selectFrom("users")
  .select("id", "name")
  .where(({ users }) => users.active.eq(true))
  .orderBy("id")
  .paginate({ page: 2, pageSize: 20 })
// SELECT "id", "name" FROM "users" WHERE ("active" = $1) ORDER BY "id" ASC LIMIT $2 OFFSET $3
// SELECT COUNT(*) AS "sumak_total" FROM "users" WHERE ("active" = $1)
```

These are two statements, not one snapshot: use a transaction when the two must agree. SQL Server needs an `orderBy()`.

## By cursor

`.cursor(keys, { limit }).page()` returns the rows with an opaque cursor for each end:

<!-- docs:setup
const secret = "a secret of at least 32 characters"
-->

```ts norun
const list = db
  .selectFrom("users")
  .select("name")
  .cursor(({ users }) => [users.name.desc(), users.id], { limit: 20 })

const first = await list.page({ secret })
// SELECT "name", "name" AS "sumak_c0", "id" AS "sumak_c1" FROM "users" ORDER BY "name" DESC, "id" ASC LIMIT $1
const next = await list.page({ after: first.endCursor, secret })
const back = await list.page({ before: next.startCursor, secret })
// each: { rows, hasNext, hasPrev, startCursor, endCursor }
```

- The keys are `.notNull()` columns of the FROM table and include its primary key or a unique constraint. JSON, bytes, arrays, vectors and intervals cannot be keys, nor a column that `dataMasking` masks.
- `secret` signs the cursor. Without it a reader can change the cursor; with it a reader can still read the keys.
- A cursor that is damaged, signed with another secret or made for another ordering throws `InvalidCursorError` before a statement runs: answer it with a 400. `after: null` is the first page.
- It does not combine with `distinct`, grouping, aggregates, a set operation, or a RIGHT or FULL join. A join that repeats a row of the FROM table can lose rows between pages.

## By key values

`cursor(by, { after | before, limit })` pages on the ordering keys. It adds the keyset condition, the ordering and the limit. Several keys expand to `a > ? OR (a = ? AND b > ?)`, which every database accepts. The values are typed by the keys and cannot be null. Give `after` or `before`, not both.

`cursor` owns the ordering: it throws after `orderBy()`, so put the ordering in the keys. A `before` page is read in reverse order and its rows come back in the order of an `after` page.

```ts
// First page
db.selectFrom("users")
  .select("id", "name")
  .cursor(({ users }) => users.id, { limit: 20 })
  .toSQL()
// SELECT "id", "name" FROM "users" ORDER BY "id" ASC LIMIT $1
// params: [20]

// Next page, after the last id seen
db.selectFrom("users")
  .select("id", "name")
  .where(({ users }) => users.active.eq(true))
  .cursor(({ users }) => users.id, { after: 41, limit: 20 })
  .toSQL()
// SELECT "id", "name" FROM "users" WHERE (("active" = $1) AND ("id" > $2)) ORDER BY "id" ASC LIMIT $3
// params: [true,41,20]

// Two keys: descending views, then id
db.selectFrom("posts")
  .select("id", "title")
  .cursor(({ posts }) => [posts.views.desc(), posts.id], { after: [100, 7], limit: 20 })
  .toSQL()
// SELECT "id", "title" FROM "posts" WHERE (("views" < $1) OR (("views" = $2) AND ("id" > $3))) ORDER BY "views" DESC, "id" ASC LIMIT $4
// params: [100,100,7,20]

// The page before id 41; rows are returned in ascending order when the query runs
db.selectFrom("users")
  .select("id", "name")
  .cursor(({ users }) => users.id, { before: 41, limit: 20 })
  .toSQL()
// SELECT "id", "name" FROM "users" WHERE ("id" < $1) ORDER BY "id" DESC LIMIT $2
// params: [41,20]
```
