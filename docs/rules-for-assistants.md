# Rules for assistants

For a coding assistant that writes sumak, and for the person who reviews what it wrote. The types or the runtime enforce most of these rules, so a mistake shows in `tsc` or as an error with a `SUMAK_` code.

The site has this documentation as text: `llms.txt` is the index, `llms-full.txt` has every page, and each page has a Markdown copy next to it, such as `select.md`.

## Before you write

1. Read the version in `node_modules/sumak/package.json`. Before 1.0 a minor version can change names; the [migration guide](../MIGRATION.md) lists each change.
2. Read the project's `defineSchema()` call. Its keys are the table and column names, and nothing else is.
3. Take an import only from the [import map](./import-map.md) or from the declarations in `node_modules/sumak/dist`. SQL functions are in `sumak/pg`, `sumak/mysql`, `sumak/sqlite` and `sumak/mssql`; one that a database lacks is not exported from its entry.
4. Do not carry a method over from another query builder. These are the usual mistakes:

| Not in sumak                          | Write                                        |
| ------------------------------------- | -------------------------------------------- |
| `.where("id", "=", 1)`                | `.where(({ users }) => users.id.eq(1))`      |
| `.where(eq(users.id, 1))`             | `.where(({ users }) => users.id.eq(1))`      |
| `.select(["id", "name"])`             | `.select("id", "name")`                      |
| `.execute()`, or awaiting the builder | `.many()`, `.one()`, `.first()` or `.exec()` |
| `isNotNull(users.age)`                | `users.age.isNull({ negate: true })`         |
| `notInArray(users.id, ids)`           | `users.id.in(ids, { negate: true })`         |
| `.returning({ id: users.id })`        | `.returning("id")`                           |
| `sql.raw(text)`                       | `sql.unsafe(text)`, for constant text only   |

## Read

<!-- docs:use getting-started#instances -->

The examples use the schema and `db` of [Getting started](./getting-started.md#quick-start).

A callback gets every table of the query by name or alias, also when there is only one. Chained `.where()` calls are joined with AND.

```ts
import { count, max } from "sumak/pg"

db.selectFrom("users")
  .select("id", "name")
  .where(({ users }) => users.active.eq(true))
  .where(({ users }) => users.id.in([1, 2, 3]))
  .orderBy("name")
  .limit(20)
  .toSQL()
// SELECT "id", "name" FROM "users" WHERE (("active" = $1) AND ("id" IN ($2, $3, $4))) ORDER BY "name" ASC LIMIT $5
// params: [true,1,2,3,20]

// posts.title is string | null: the table on the open side of an outer join is nullable
db.selectFrom("users")
  .leftJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
  .select(({ users, posts }) => ({ name: users.name, title: posts.title }))
  .toSQL()
// SELECT "users"."name" AS "name", "posts"."title" AS "title" FROM "users" LEFT JOIN "posts" ON ("posts"."userId" = "users"."id")

db.selectFrom("posts")
  .select(({ posts }) => ({ n: count(), best: max(posts.views) }))
  .toSQL()
// SELECT COUNT(*) AS "n", MAX("views") AS "best" FROM "posts"
```

- `.many()` gives an array. `.one()` gives the row and throws for none or for more than one. `.first()` gives the row or `null`, not `undefined`.
- Select the columns you need. The row type has those and no others.
- For a clause that depends on the request use [`$if()`](./dynamic-filters.md#if--conditional-clause). Do not build SQL text.

## Write

`update()` and `deleteFrom()` need `.where()`. Write `.allRows()` only when the person asked for every row.

```ts
db.insertInto("users").values({ name: "Ada", email: "ada@example.com" }).returning("id").toSQL()
// INSERT INTO "users" ("name", "email") VALUES ($1, $2) RETURNING "id"
// params: ["Ada","ada@example.com"]

db.update("users")
  .set({ active: false })
  .where(({ users }) => users.id.eq(1))
  .toSQL()
// UPDATE "users" SET "active" = $1 WHERE ("id" = $2)
// params: [false,1]

db.insertInto("users")
  .values({ name: "Ada", email: "ada@example.com" })
  .onConflict(["email"])
  .doUpdate(({ excluded }) => ({ name: excluded.name }))
  .toSQL()
// INSERT INTO "users" ("name", "email") VALUES ($1, $2) ON CONFLICT ("email") DO UPDATE SET "name" = "excluded"."name"
// params: ["Ada","ada@example.com"]
```

- A write without `returning()` ends in `.exec()`, which gives `{ affected }`.
- MySQL has no `returning()`. Read `insertId` from `.exec()`:

```ts norun
const { insertId } = await mysqlDb
  .insertInto("users")
  .values({ name: "Ada", email: "ada@example.com" })
  .exec()
```

## Values

Every value is a parameter. In a template `${value}` is bound, not pasted:

```ts
import { sql } from "sumak"

const minAge = 18

db.selectFrom("users")
  .select("id")
  .where(({ users }) => sql<boolean>`${users.age} >= ${minAge}`)
  .toSQL()
// SELECT "id" FROM "users" WHERE "users"."age" >= $1
// params: [18]
```

- Never put user input into `sql.unsafe()`, `unsafeSqlFn()`, `.collate()` or a string you build. They are for constant text.
- An object is written to a json column as it is, and bound elsewhere with `sql.json()`. A PostgreSQL array is `sql.array()`.
- To match user text in a `LIKE`, use `contains()`, `startsWith()` or `endsWith()`, which escape `%` and `_`.
- Never run or log the text of `.toDebugSQL()`: it holds the values.

## Transactions

Inside the callback send every statement through its instance, never through the outer `db`:

```ts norun
await db.transaction(async (trx) => {
  const user = await trx
    .insertInto("users")
    .values({ name: "Ada", email: "ada@example.com" })
    .returning("id")
    .one()
  await trx.insertInto("posts").values({ userId: user.id, title: "Hello" }).exec()
})
```

Catch a database error by its `kind`, which is the same on every database, not by the code of the client:

```ts norun
import { DbError } from "sumak"

try {
  await db.insertInto("users").values({ name: "Ada", email: "ada@example.com" }).exec()
} catch (error) {
  if (!(error instanceof DbError) || error.kind !== "unique") throw error
}
```

## A query that runs often

Build it once, at the top of a module, and give it the values at each call:

```ts
import { placeholder } from "sumak"

const findUser = db
  .selectFrom("users")
  .select("id", "name")
  .where(({ users }) => users.id.eq(placeholder("id")))
  .toCompiled<{ id: number }>()

findUser({ id: 42 })
// { sql: 'SELECT "id", "name" FROM "users" WHERE ("id" = $1)', params: [42] }
```

`findUser.first({ id: 42 })` runs it. In a transaction use `trx.prepared(findUser)`.

## Schema and migrations

- A column is nullable until it has `.notNull()` or `.primaryKey()`. `serial()` alone is not a primary key.
- To change the database, change the schema and run `sumak migrate generate --name <name>`. Do not write DDL by hand next to it, and do not edit a file that was applied.
- `--allow-destructive` and `--yes` let a command drop data. Do not add them; show the person what the command printed.
- When the command stops at a possible rename, ask which one it is. `--rename` keeps the values, `--no-rename` drops them.

## Before you say it is done

1. Run the project's type check. A wrong column, a missing `returning()` and a function of another database are type errors.
2. Print the statement with `.toSQL()` in a test and read it.
3. Read [What sumak does not do](./what-sumak-does-not-do.md) before you promise a feature.
