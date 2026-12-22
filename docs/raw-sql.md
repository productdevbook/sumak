# Raw SQL

<!-- docs:use getting-started#instances -->

The examples use the schema and `db` of [Getting started](./getting-started.md#quick-start).

## `sql` tagged template

An interpolated value is bound as a parameter. An interpolated expression is embedded where it stands: a column, a function, a condition, a subquery through `scalar()`, or another `sql`. `undefined` and a function throw `InvalidArgumentError`. `sql` returns an `Expression`, so it works in `select`, `where` and everywhere else. The type argument is the type you claim for the result.

```ts
import { sql } from "sumak"

db.selectFrom("users")
  .select(({ users }) => ({ id: users.id, today: sql<string>`CURRENT_DATE` }))
  .where(({ users }) => sql<boolean>`lower(${users.name}) = ${"alice"}`)
  .toSQL()
// SELECT "id" AS "id", CURRENT_DATE AS "today" FROM "users" WHERE lower("users"."name") = $1
// params: ["alice"]

// Identifiers and tables, quoted for the dialect
db.selectFrom("users")
  .select({ id: sql<number>`${sql.ref("id")}` })
  .toSQL()
// SELECT "id" AS "id" FROM "users"
```

| Helper                                              | Prints                                                                                     |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `sql.ref(name, table?)`, `sql.table(name, schema?)` | a quoted identifier; `sql.ref` takes schema keys                                           |
| `sql.id("users", "name")`                           | `"users"."name"`, one to three **database** names                                          |
| `sql.lit(value)`                                    | a literal in the text                                                                      |
| `sql.list([1, 2])`                                  | `($1, $2)`; an empty list throws                                                           |
| `sql.join(parts, separator?)`                       | the expressions in `parts`, separated by `, ` or by `separator`, which is a `sql` template |
| `sql.json(value)`                                   | `$1::jsonb` on PostgreSQL, a placeholder elsewhere                                         |
| `sql.array(values, type?)`                          | `$1` or `$1::text[]`, PostgreSQL only                                                      |

A raw predicate is printed in parentheses next to AND and after NOT, so an `OR` inside it cannot widen the filter around it.

## A whole statement: `db.raw`

`db.raw` takes a template for a complete statement. Values are parameters, and it runs through the same plugins and hooks. It has `toSQL`, `many`, `one`, `first` and `exec`. Its rows are returned as the driver gave them: there is no schema to decode them with.

```ts
db.raw`SELECT * FROM users WHERE id = ${1}`.toSQL()
// SELECT * FROM users WHERE id = $1
// params: [1]
```

## Parameters

A parameter is `null`, a boolean, a finite number, a bigint, a string, a valid `Date` or a `Uint8Array`. A bigint is sent as its decimal string. A value bound against a column goes through the column's codec first (a `Date` is UTC text, a boolean is `1` or `0` on SQLite, an object for a json column is JSON text); a value with no column behind it (`val()`, a `sql` template) is encoded by its type. Anything else throws when the query is compiled, because a driver may read an object or an array as SQL text (older mysql2 versions expand an object into SQL fragments).

- **JSON.** `sql.json(value)` binds JSON text. A json column in `values()` and `set()` takes the object directly, also bound as JSON text.
- **PostgreSQL arrays.** `sql.array(values)`. The arguments of array functions are wrapped for you. On the other databases it throws.
- **A query is not a value.** Passing one to `eq()` throws and points to `scalar()`.
- `NaN`, `Infinity` and an invalid `Date` throw.

```ts
import { sql } from "sumak"

db.selectFrom("users")
  .select("id")
  .where(({ users }) => sql<boolean>`${users.meta} = ${sql.json({ plan: "pro" })}`)
  .toSQL()
// SELECT "id" FROM "users" WHERE "users"."meta" = $1::jsonb
// params: ["{\"plan\":\"pro\"}"]

db.selectFrom("users")
  .select("id")
  .where(({ users }) => sql<boolean>`${users.id} = ANY(${sql.array([1, 2, 3])})`)
  .toSQL()
// SELECT "id" FROM "users" WHERE "users"."id" = ANY($1)
// params: [[1,2,3]]
```

## Reading the SQL

`.toSQL({ pretty: true })` puts each clause on its own line, with the same parameters. `.toDebugSQL()` writes the values into the text, for a database console:

```ts
db.selectFrom("users")
  .select("id")
  .where(({ users }) => users.name.eq("O'Brien"))
  .toDebugSQL()
// SELECT "id" FROM "users" WHERE ("name" = 'O''Brien')
```

Never run or log the debug text in an application: it holds the values.

## `sql.unsafe()` and `unsafeSqlFn()` escape hatches

> [!WARNING]
> `sql.unsafe(text)` puts its argument into the SQL with **no validation and no parameterization**. Never pass user input: it is a SQL injection vector. Use it for constant text (SQL keywords, column lists, `ARRAY[...]` literals). For a function call with parameterized arguments, `sqlFn(name, ...args)` only lets you choose the function name, and `unsafeSqlFn` skips even the name check.

```ts
import { sql } from "sumak"

const ordering = "lower(name)" // constant text only

db.selectFrom("users")
  .select("id")
  .orderBy(() => sql.unsafe(ordering))
  .toSQL()
// SELECT "id" FROM "users" ORDER BY lower(name) ASC
```

To find every place raw SQL enters a codebase, scan the AST in CI with `findRawNodes(node)` / `hasRawNodes(node)` (both take the node from `.build()`), or install `setUnsafeWarnHandler(handler)` in development to be told when `unsafeSqlFn` runs.
