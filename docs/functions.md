# Functions

<!-- docs:use getting-started#instances -->

The examples use the schema and `db` of [Getting started](./getting-started.md#quick-start).

About 145 SQL functions, each defined once. They accept an expression or a plain value (bound as a parameter) and return an `Expression` with a null-aware type: `sum` of an `integer()` column is `number | null`, `count` is `number`, `upper(x)` is null only when `x` can be.

**Functions are exported per dialect**, from `sumak/pg`, `sumak/mysql`, `sumak/sqlite` and `sumak/mssql`. A function a database lacks is not exported from its entry, so using it is an import error; where a function exists but a form of it does not, the printer throws `UnsupportedDialectFeatureError` when the query is compiled. Nothing is printed that the database cannot run.

```ts
import { count, sum, avg, min, max } from "sumak/pg"

db.selectFrom("posts")
  .select(({ posts }) => ({ n: count(), total: sum(posts.views), best: max(posts.views) }))
  .toSQL()
// SELECT COUNT(*) AS "n", SUM("views") AS "total", MAX("views") AS "best" FROM "posts"
```

## Aggregates

`count`, `sum`, `avg`, `min`, `max`, `anyValue`, `stringAgg`, `arrayAgg`, `jsonAgg`, `percentileCont`, `percentileDisc`, `stddev`, `variance` (and the `Samp` / `Pop` forms), `corr`, `covarPop`, `covarSamp`, `regr*`, `bitAnd`, `bitOr`, `boolAnd`, `boolOr`. `stddev` and `variance` are the **sample** forms on every database.

Aggregate options are methods: `count(x, { distinct: true })`, `.filter(condition)`, `.orderBy(...)` and `.withinGroup(...)`. `.filter()` works on every database: MySQL, MariaDB and SQL Server get `COUNT(CASE WHEN … THEN 1 END)`, and throw for a JSON or bit aggregate.

`sum()` and `avg()` have the type of their column where a number would lose digits:

```ts
import { bigint, defineSchema, numeric, sumak } from "sumak"
import { avg, pgDialect, sum } from "sumak/pg"

const db = sumak({
  dialect: pgDialect(),
  schema: defineSchema({ tables: { files: { price: numeric(10, 2), size: bigint() } } }),
})

// { paid: string | null, bytes: bigint | null, mean: number | null }
db.selectFrom("files")
  .select(({ files }) => ({
    paid: sum(files.price),
    bytes: sum(files.size),
    mean: avg(files.size),
  }))
  .toSQL()
// SELECT SUM("price") AS "paid", SUM("size") AS "bytes", AVG("size") AS "mean" FROM "files"
```

[Computed values](./data-types.md#computed-values) lists the other types. On SQL Server the average of an `integer()` or `bigint()` column is a whole number, because `AVG` keeps the type there.

Over no rows, or only NULLs, `bitAnd()` is `null` on PostgreSQL. MySQL and MariaDB return 2^64 - 1, which a number cannot hold, so sumak throws `ResultDecodeError`. Count first to get `null` there too (`bitOr()` and `bitXor()` are `0`):

```ts
import { bitAnd, case_, count } from "sumak/mysql"

mysqlDb
  .selectFrom("posts")
  .select(({ posts }) => ({
    flags: case_().when(count(posts.views).gt(0), bitAnd(posts.views)).end(),
  }))
  .toSQL()
// SELECT CASE WHEN (COUNT(`views`) > ?) THEN BIT_AND(`views`) END AS `flags` FROM `posts`
// params: [0]
```

A `stringAgg` is not cut at the server's default length: on MySQL the statement carries a `SET_VAR(group_concat_max_len=…)` hint, on MariaDB it starts with `SET STATEMENT`.

```ts
import { count, stringAgg, percentileCont } from "sumak/pg"

db.selectFrom("users")
  .select(({ users }) => ({
    distinctAges: count(users.age, { distinct: true }),
    adults: count().filter(users.age.gte(18)),
    names: stringAgg(users.name, ", ").orderBy(users.name.asc()),
    medianAge: percentileCont(0.5).withinGroup(users.age.asc()),
  }))
  .toSQL()
// SELECT COUNT(DISTINCT "age") AS "distinctAges", COUNT(*) FILTER (WHERE ("age" >= $1)) AS "adults", STRING_AGG("name", ', ' ORDER BY "name" ASC) AS "names", PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY "age" ASC) AS "medianAge" FROM "users"
// params: [18]
```

## Window functions

`rowNumber`, `rank`, `denseRank`, `ntile`, `lag`, `lead`, `firstValue`, `lastValue`, `nthValue`, and every aggregate, become window functions with `.over(...)`. A window is `{ partitionBy, orderBy, frame }`, or the name of one declared with `.window(name, spec)`. `.ignoreNulls()` before `.over()` on `lag`, `lead`, `firstValue`, `lastValue` and `nthValue` needs `pgDialect({ version: 19 })` or `mssqlDialect({ version: 2022 })`.

```ts
import { rowNumber, rank, lag, sum } from "sumak/pg"

db.selectFrom("posts")
  .select(({ posts }) => ({
    id: posts.id,
    rn: rowNumber().over({ partitionBy: [posts.userId], orderBy: [posts.views.desc()] }),
    previous: lag(posts.views, 1).over({ orderBy: [posts.id] }),
    running: sum(posts.views).over("w"),
  }))
  .window("w", ({ posts }) => ({ orderBy: [posts.id] }))
  .toSQL()
// SELECT "id" AS "id", ROW_NUMBER() OVER (PARTITION BY "userId" ORDER BY "views" DESC) AS "rn", LAG("views", 1) OVER (ORDER BY "id" ASC) AS "previous", SUM("views") OVER "w" AS "running" FROM "posts" WINDOW "w" AS (ORDER BY "id" ASC)
```

The value has the same type on every database: `rn` is a `number`, `previous` the value of its column or `null`, `running` what `sum()` gives for that column.

## String

`upper`, `lower`, `concat`, `concatWs` (skips NULL), `substring`, `left`, `right`, `lpad`, `rpad`, `repeat`, `trim`, `ltrim`, `rtrim`, `length`, `replace`, `position`, `overlay`, `reverse`, `regexpReplace`, `regexpLike`, `regexpMatches`, `regexpSubstr`. `length()` counts characters on every database (SQL Server's `LEN` ignores trailing spaces).

```ts
import { upper, concat, substring, length } from "sumak/pg"

db.selectFrom("users")
  .select(({ users }) => ({
    shout: upper(users.name),
    full: concat(users.name, " <", users.email, ">"),
    initial: substring(users.name, 1, 1),
    size: length(users.email),
  }))
  .toSQL()
// SELECT UPPER("name") AS "shout", CONCAT("name", $1::text, "email", $2::text) AS "full", SUBSTRING("name", 1, 1) AS "initial", LENGTH("email") AS "size" FROM "users"
// params: [" <",">"]
```

## Numeric

`abs`, `round`, `trunc`, `ceil`, `floor`, `power`, `sqrt`, `ln`, `log` (base 10), `exp`, `sign`, `pi`, `degrees`, `radians`, `sin`, `cos`, `tan`, `atan2`, `random` (from 0 up to 1), `greatest`, `least`. On SQL Server `greatest` and `least` need `mssqlDialect({ version: 2022 })`.

```ts
import { round, greatest } from "sumak/pg"

db.selectFrom("posts")
  .select(({ posts }) => ({ avgViews: round(posts.views, 1), top: greatest(posts.views, 10) }))
  .toSQL()
// SELECT ROUND("views"::numeric, 1)::float8 AS "avgViews", GREATEST("views", $1) AS "top" FROM "posts"
// params: [10]
```

On PostgreSQL `round(x, n)` and `trunc(x, n)` return a `float8`. A numeric with more digits than that holds needs `sql`.

## Conditional

```ts
import { coalesce, nullif } from "sumak/pg"

db.selectFrom("users")
  .select(({ users }) => ({
    age: coalesce(users.age, 0), // number: one argument cannot be null
    other: nullif(users.name, "unknown"),
  }))
  .toSQL()
// SELECT COALESCE("age", $1) AS "age", NULLIF("name", $2) AS "other" FROM "users"
// params: [0,"unknown"]
```

## Date and time

`now`, `currentTimestamp`, `extract`, `dateTrunc`, `age`, `dateAdd`, `dateSub`, `dateDiff`. `dateDiff(unit, start, end)` takes `"day"`, `"month"` or `"year"` and counts the calendar boundaries crossed: from 2024-12-31 to 2025-01-01 is one day, one month and one year.

```ts
import { extract, dateAdd, now } from "sumak/pg"

db.selectFrom("users")
  .select({ year: extract("year", now()), tomorrow: dateAdd(now(), 1, "day") })
  .toSQL()
// SELECT EXTRACT(YEAR FROM NOW()) AS "year", (NOW() + INTERVAL '1 days') AS "tomorrow" FROM "users"
```

## Your own function call

`sqlFn(name, ...args)` calls a function by name with parameterized arguments; the name must be a plain identifier. `unsafeSqlFn` skips that check: never pass user input. A function that a `defineSchema` declares is typed: `db.fn.priceWithTax({ net: posts.price })` (see [Functions and Triggers](./database-functions.md#functions-and-triggers)).
