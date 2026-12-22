# Expressions

<!-- docs:use getting-started#instances -->

The examples use the schema and `db` of [Getting started](./getting-started.md#quick-start).

`Expression<T>` is the one expression class. A column from the scope is one, so are the results of functions, `val()` and `sql`. Everywhere an expression is expected you may pass a plain value instead, and it is bound as a parameter.

`val(x)` is a bound parameter. `sql.lit(x)` writes the value into the statement, which is what DDL needs: column defaults, function bodies and trigger arguments cannot hold parameters.

## Computed columns and arithmetic

```ts
db.selectFrom("posts")
  .select(({ posts }) => ({
    id: posts.id,
    doubled: posts.views.mul(2),
    shifted: posts.views.add(1).sub(posts.id),
  }))
  .toSQL()
// SELECT "id" AS "id", ("views" * $1) AS "doubled", (("views" + $2) - "id") AS "shifted" FROM "posts"
// params: [2,1]
```

`add`, `sub`, `mul`, `div`, `mod` and `neg` are methods on a numeric expression. The result is `number | null` when either side can be null. `.cast<R>(dataType)` is `CAST(x AS type)` with the result type you give.

`.collate(name)` on a string sets the collation in WHERE, ORDER BY and SELECT: `users.name.collate("C").asc()` prints `"name" COLLATE "C" ASC`. The name is part of the SQL text, so never take it from user input; a character outside an identifier throws `UnsafeInputError`.

## CASE / WHEN

```ts
import { case_, caseOn } from "sumak/pg"

db.selectFrom("users")
  .select(({ users }) => ({
    label: case_()
      .when(users.age.lt(18), "minor")
      .when(users.age.lt(65), "adult")
      .else_("senior")
      .end(),
    plan: caseOn(users.active).when(true, "enabled").else_("disabled").end(),
  }))
  .toSQL()
// SELECT CASE WHEN ("age" < $1) THEN $2 WHEN ("age" < $3) THEN $4 ELSE $5 END AS "label", CASE "active" WHEN $6 THEN $7 ELSE $8 END AS "plan" FROM "users"
// params: [18,"minor",65,"adult","senior",true,"enabled","disabled"]
```

Without `else_` the result type includes `null`.

## JSON

On a `json` / `jsonb` column, `.at(key)` is `->` (typed from the column's type) and `.text(key)` is `->>`:

```ts
db.selectFrom("users")
  .select(({ users }) => ({ plan: users.meta.at("plan"), planText: users.meta.text("plan") }))
  .where(({ users }) => users.meta.text("plan").eq("pro"))
  .toSQL()
// SELECT "meta"->'plan' AS "plan", "meta"->>'plan' AS "planText" FROM "users" WHERE ("meta"->>'plan' = $1)
// params: ["pro"]
```

On SQL Server `.at()` and `.text()` read through `OPENJSON`, which makes them a subquery there: they cannot stand in GROUP BY, in an aggregate or in `returning()`. Read the value in a derived table first.

`jsonValue`, `jsonQuery`, `jsonExists`, `jsonBuildObject` and `toJson` are functions; [Where the functions exist](./dialects.md#where-the-functions-exist) says on which database.

These work on a `jsonb` column of PostgreSQL. `jsonContains` is also in `sumak/mysql`, where `JSON_CONTAINS` looks inside array elements too.

| Function                                                                           | Operator                  |
| ---------------------------------------------------------------------------------- | ------------------------- |
| `jsonContains(doc, value)`, `jsonContainedBy(doc, value)`                          | `@>`, `<@`                |
| `jsonHasKey(doc, key)`, `jsonHasAnyKey(doc, keys)`, `jsonHasAllKeys(doc, keys)`    | `?`, `?\|`, `?&`          |
| `jsonConcat(doc, value)`, `jsonSet(doc, path, value)`, `jsonDeletePath(doc, path)` | `\|\|`, `jsonb_set`, `#-` |

```ts
import { jsonContains } from "sumak/pg"

db.selectFrom("users")
  .select("id")
  .where(({ users }) => jsonContains(users.meta, { plan: "pro" }))
  .toSQL()
// SELECT "id" FROM "users" WHERE ("meta" @> $1::jsonb)
// params: ["{\"plan\":\"pro\"}"]
```

## Arrays (PostgreSQL)

```ts
import { array, anyOf } from "sumak/pg"

db.selectFrom("users")
  .select("id")
  .where(({ users }) => users.id.eq(anyOf(array([1, 2, 3]))))
  .toSQL()
// SELECT "id" FROM "users" WHERE ("id" = ANY (ARRAY[$1::int4, $2::int4, $3::int4]))
// params: [1,2,3]
```

`array`, `arrayContains`, `arrayContainedBy`, `arrayOverlaps`, `arrayAppend`, `arrayPrepend`, `arrayCat`, `arrayLength`, `arrayPosition`, `arrayPositions`, `arrayRemove`, `arrayReplace`, `arrayToString`, and `unnest` are exported from `sumak/pg` only; `anyOf` and `allOf` are also in `sumak/mysql` and `sumak/mssql`.

For [pgvector](https://github.com/pgvector/pgvector), `l2Distance` (`<->`), `cosineDistance` (`<=>`), `negativeInnerProduct` (`<#>`) and `l1Distance` (`<+>`) take a `vector` column and an array: `.orderBy(({ docs }) => l2Distance(docs.embedding, [1, 2, 3]))` prints `ORDER BY ("embedding" <-> $1::vector) ASC`.

## A type error with your own message

sumak refuses a call with a type whose key is the message, so the compiler prints it. A helper of your own can do the same with `Problem`:

```ts norun
import type { Problem } from "sumak"

type NonEmpty<T extends string> = T extends "" ? Problem<"tag() needs a name: pass one"> : T

declare function tag<T extends string>(name: T & NonEmpty<T>): void

tag("a")
```
