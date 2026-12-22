# WHERE Conditions

<!-- docs:use getting-started#instances -->

The examples use the schema and `db` of [Getting started](./getting-started.md#quick-start).

Every expression has the comparison methods. The right side is a value of the column's type, bound as a parameter, or another expression.

## Comparisons

```ts
db.selectFrom("users")
  .select("id")
  .where(({ users }) => users.age.eq(30)) // =
  .where(({ users }) => users.age.neq(30)) // !=
  .where(({ users }) => users.age.gt(30)) // >
  .where(({ users }) => users.age.gte(30)) // >=
  .where(({ users }) => users.age.lt(30)) // <
  .where(({ users }) => users.age.lte(30)) // <=
  .toSQL()
// SELECT "id" FROM "users" WHERE (((((("age" = $1) AND ("age" != $2)) AND ("age" > $3)) AND ("age" >= $4)) AND ("age" < $5)) AND ("age" <= $6))
// params: [30,30,30,30,30,30]
```

## Pattern matching

```ts
db.selectFrom("users")
  .select("id")
  .where(({ users }) => users.name.like("A%"))
  .where(({ users }) => users.email.like("%@spam.test", { negate: true }))
  .where(({ users }) => users.name.like("a%", { insensitive: true })) // ILIKE
  .toSQL()
// SELECT "id" FROM "users" WHERE ((("name" LIKE $1) AND ("email" NOT LIKE $2)) AND ("name" ILIKE $3))
// params: ["A%","%@spam.test","a%"]
```

`insensitive` is `ILIKE` on PostgreSQL and `LOWER()` on both sides on MySQL, MariaDB and SQL Server, where an index on the column may not be used. SQLite throws: its `LIKE` already ignores ASCII case.

To match user text literally, use `contains`, `startsWith` or `endsWith`. They escape `%` and `_`, and take `insensitive` and `negate` like `like`:

```ts
db.selectFrom("users")
  .select("id")
  .where(({ users }) => users.name.contains("50%"))
  .toSQL()
// SELECT "id" FROM "users" WHERE ("name" LIKE $1 ESCAPE '\')
// params: ["%50\\%%"]
```

`%` and `_` in a pattern of `like` are wildcards. For your own pattern around user text, run the text through `escapeLike(text, escape = "\\")` and pass the same character as `escape`: `like` then prints `ESCAPE '<c>'` on every database, so the pattern means the same everywhere. Without `escape`, PostgreSQL, MySQL and MariaDB read a backslash as the escape and SQLite and SQL Server have none. `escapeLike` also escapes `[`, a wildcard on SQL Server. An `escape` that is not one character, is NUL, or is `%`, `_` or `[` throws `InvalidArgumentError`.

```ts
import { escapeLike } from "sumak"

const term = "50%" // user text

db.selectFrom("users")
  .select("id")
  .where(({ users }) => users.name.like(`${escapeLike(term, "!")}%`, { escape: "!" }))
  .toSQL()
// SELECT "id" FROM "users" WHERE ("name" LIKE $1 ESCAPE '!')
// params: ["50!%%"]
```

## Range and lists

```ts
db.selectFrom("users")
  .select("id")
  .where(({ users }) => users.age.between(18, 65))
  .where(({ users }) => users.id.in([1, 2, 3]))
  .where(({ users }) => users.id.in([4, 5], { negate: true })) // NOT IN
  .toSQL()
// SELECT "id" FROM "users" WHERE ((("age" BETWEEN $1 AND $2) AND ("id" IN ($3, $4, $5))) AND ("id" NOT IN ($6, $7)))
// params: [18,65,1,2,3,4,5]
```

On PostgreSQL, `sumak({ inList: "array" })` binds a list as one array, so every list length has one SQL text. Lists of json and array columns stay as they are.

```ts
import { sumak } from "sumak"
import { pgDialect } from "sumak/pg"

const arrays = sumak({ dialect: pgDialect(), schema, inList: "array" })

arrays
  .selectFrom("users")
  .select("id")
  .where(({ users }) => users.id.in([1, 2, 3]))
  .toSQL()
// SELECT "id" FROM "users" WHERE ("id" = ANY($1::int4[]))
// params: [[1,2,3]]
```

## Rows of values

`tuple` compares several columns at once. SQL Server has no row values, so the comparison is written out there with AND and OR.

```ts
import { tuple } from "sumak/pg"

db.selectFrom("posts")
  .select("id")
  .where(({ posts }) =>
    tuple(posts.userId, posts.views).in([
      [1, 10],
      [2, 20],
    ]),
  )
  .toSQL()
// SELECT "id" FROM "posts" WHERE (("userId", "views") IN (($1, $2), ($3, $4)))
// params: [1,10,2,20]
```

## Equality on several columns

`whereEq` is on select, update and delete. `null` becomes `IS NULL`, `undefined` and an empty object throw.

```ts
db.selectFrom("users").select("id").whereEq({ age: 30, managerId: null }).toSQL()
// SELECT "id" FROM "users" WHERE (("age" = $1) AND ("managerId" IS NULL))
// params: [30]
```

Do not pass a request body to it: the caller would choose which columns are filtered.

## Null checks

```ts
db.selectFrom("users")
  .select("id")
  .where(({ users }) => users.age.isNull())
  .toSQL()
// SELECT "id" FROM "users" WHERE ("age" IS NULL)

db.selectFrom("users")
  .select("id")
  .where(({ users }) => users.age.isNull({ negate: true }))
  .toSQL()
// SELECT "id" FROM "users" WHERE ("age" IS NOT NULL)
```

## Null-safe comparison

```ts
db.selectFrom("users")
  .select("id")
  .where(({ users }) => users.age.distinctFrom(30)) // IS DISTINCT FROM, null-safe
  .toSQL()
// SELECT "id" FROM "users" WHERE ("age" IS DISTINCT FROM $1)
// params: [30]
```

## Logical combinators

`and`, `or` and `not` take any number of boolean expressions. `.and()`, `.or()` and `.not()` are also methods.

```ts
import { and, or, not } from "sumak"

db.selectFrom("users")
  .select("id")
  .where(({ users }) =>
    and(users.active.eq(true), or(users.age.gte(18), not(users.email.like("%@kids.test")))),
  )
  .toSQL()
// SELECT "id" FROM "users" WHERE (("active" = $1) AND (("age" >= $2) OR (NOT ("email" LIKE $3))))
// params: [true,18,"%@kids.test"]
```

## Column to column

```ts
db.selectFrom("users")
  .select("id")
  .where(({ users }) => users.id.eq(users.managerId))
  .toSQL()
// SELECT "id" FROM "users" WHERE ("id" = "managerId")
```
