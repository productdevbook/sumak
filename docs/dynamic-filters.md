# Conditional / Dynamic Queries

<!-- docs:use getting-started#instances -->

The examples use the schema and `db` of [Getting started](./getting-started.md#quick-start).

## `$if()` — conditional clause

`$if(condition, apply)` applies the change only when the condition holds. Columns it adds to the row are optional, because the condition may be false. A change that adds a source (a join) is a type error, since callbacks after it could not know the scope. `insertInto`, `update`, `deleteFrom` and `mergeInto` have `$if` too; there the change must keep the returned row, so call `returning()` outside it.

```ts
function listUsers(filter: { active?: boolean; minAge?: number }) {
  return db
    .selectFrom("users")
    .select("id", "name")
    .$if(filter.active !== undefined, (q) =>
      q.where(({ users }) => users.active.eq(filter.active!)),
    )
    .$if(filter.minAge !== undefined, (q) => q.where(({ users }) => users.age.gte(filter.minAge!)))
}

listUsers({ active: true }).toSQL()
// SELECT "id", "name" FROM "users" WHERE ("active" = $1)
// params: [true]
```

## `$call()` — reusable query fragments

```ts
const base = db.selectFrom("posts").select("id", "title")
const published = (q: typeof base) => q.where(({ posts }) => posts.published.eq(true))

base.$call(published).toSQL()
// SELECT "id", "title" FROM "posts" WHERE ("published" = $1)
// params: [true]
```

## `clear*()` — reset clauses

`clearWhere()`, `clearOrderBy()`, `clearLimit()`, `clearOffset()`, `clearGroupBy()`, `clearHaving()` and `clearSelect()` remove a clause so a base query can be reused.

```ts
db.selectFrom("users")
  .select("id")
  .where(({ users }) => users.active.eq(true))
  .orderBy("id")
  .clearWhere()
  .toSQL()
// SELECT "id" FROM "users" ORDER BY "id" ASC
```
