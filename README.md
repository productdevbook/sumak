<p align="center">
  <br>
  <img src=".github/assets/cover.jpg" alt="sumak — Type-safe SQL query builder" width="100%">
  <br><br>
  <b style="font-size: 2em;">sumak</b>
  <br><br>
  Type-safe SQL query builder with powerful SQL printers.
  <br>
  Zero dependencies, AST-first, hookable, tree-shakeable. Pure TypeScript, works everywhere.
  <br><br>
  <a href="https://npmjs.com/package/sumak"><img src="https://img.shields.io/npm/v/sumak?style=flat&colorA=18181B&colorB=e11d48" alt="npm version"></a>
  <a href="https://npmjs.com/package/sumak"><img src="https://img.shields.io/npm/dm/sumak?style=flat&colorA=18181B&colorB=e11d48" alt="npm downloads"></a>
  <a href="https://bundlephobia.com/result?p=sumak"><img src="https://img.shields.io/bundlephobia/minzip/sumak?style=flat&colorA=18181B&colorB=e11d48" alt="bundle size"></a>
  <a href="https://github.com/productdevbook/sumak/blob/main/LICENSE"><img src="https://img.shields.io/github/license/productdevbook/sumak?style=flat&colorA=18181B&colorB=e11d48" alt="license"></a>
  <br><br>
  <a href="https://namespace.so/github-actions/?utm_source=oss&utm_campaign=productdevbook_sumak"><img alt="CI powered by Namespace" src="https://namespace.so/oss/badge.svg" height="28" /></a>
</p>

---

## Table of Contents

- [Install](#install)
- [Quick Start](#quick-start)
- [Migrating from kysely or drizzle?](#migrating-from-kysely-or-drizzle)
- [SELECT](#select)
- [INSERT](#insert)
- [UPDATE](#update)
- [DELETE](#delete)
- [WHERE Conditions](#where-conditions)
- [Joins](#joins)
- [Expressions](#expressions)
- [Aggregates](#aggregates)
- [Window Functions](#window-functions)
- [SQL Functions](#sql-functions)
- [Subqueries](#subqueries)
- [Set Operations](#set-operations)
- [CTEs (WITH)](#ctes-with)
- [Conditional / Dynamic Queries](#conditional--dynamic-queries)
- [Raw SQL](#raw-sql)
- [ON CONFLICT / Upsert](#on-conflict--upsert)
- [MERGE](#merge-sql2003)
- [Row Locking](#row-locking)
- [Schema Builder (DDL)](#schema-builder-ddl)
- [Full-Text Search](#full-text-search)
- [Temporal Tables](#temporal-tables-sql2011)
- [JSON Optics](#json-optics)
- [Compiled Queries](#compiled-queries)
- [Query Optimization](#query-optimization)
- [Plugins](#plugins)
- [Hooks](#hooks)
- [Dialects](#dialects)
- [Namespaces](#namespaces)
- [Transactions](#transactions)
- [Executing Queries (Driver)](#executing-queries-driver)
- [Migrations](#migrations)
- [Schema as code](#schema-as-code)
- [Introspection](#introspection)
- [CLI](#cli)
- [Benchmarks](#benchmarks)
- [Examples](#examples)
- [Architecture](#architecture)

---

## Install

```sh
npm install sumak
```

## Quick Start

Define your tables and create a typed instance:

```ts
import { sumak, pgDialect, serial, text, boolean, integer, jsonb } from "sumak"

const db = sumak({
  dialect: pgDialect(),
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      email: text().notNull(),
      age: integer(),
      active: boolean().defaultTo(true),
      meta: jsonb(),
    },
    posts: {
      id: serial().primaryKey(),
      title: text().notNull(),
      userId: integer().references("users", "id"),
    },
  },
})
```

That's it. `db` now knows every table, column, and type. All queries are fully type-checked.

### README conventions

Many examples below use `col.name`, `col.price`, etc. as shorthand for a
column reference. This is **documentation shorthand**, not an actual
import — the real ways to produce a column expression are:

- **Callback form (recommended):** `.where(({ name, price }) => ...)` —
  the proxy object exposes a typed `Col<T>` per column. Most examples
  can be rewritten this way.
- **`new Col("name")`:** when you need a column outside a `.where()`
  callback (e.g. building an expression for `select({ total: op.mul(...) })`),
  construct a `Col` directly: `new Col("price")`.

Where the example uses a bare `col.X`, mentally replace it with one of
the two idioms above.

### Row Types (`InferSelectModel`, etc.)

Three top-level helpers infer row shapes from a column map — useful for
typing function arguments, API responses, and form payloads without
hand-rolling matching interfaces. The names match drizzle's so users
coming from there find the same API; the underlying mechanics are
sumak's existing `Selectable<T>` / `Insertable<T>` / `Updateable<T>`.

```ts
import { InferSelectModel, InferInsertModel, InferUpdateModel } from "sumak"

const tables = {
  users: {
    id: serial().primaryKey(),
    name: text().notNull(),
    active: boolean().defaultTo(true),
    age: integer().nullable(),
  },
}

type User = InferSelectModel<typeof tables.users>
//   { id: number; name: string; active: boolean; age: number | null }

type NewUser = InferInsertModel<typeof tables.users>
//   { name: string; id?: number; active?: boolean | undefined; age?: number | null }

type UserUpdate = InferUpdateModel<typeof tables.users>
//   { id?: number; name?: string; active?: boolean; age?: number | null }
```

`InferSelectModel` keeps every column required and respects column
nullability (`T | null`, never `T | undefined`). `InferInsertModel`
makes generated / default / nullable columns optional.
`InferUpdateModel` is the partial form — every column optional, matching
sumak's `.update(...).set(...)` semantics.

## SELECT

```ts
// Basic select
db.selectFrom("users").select("id", "name").toSQL()
// SELECT "id", "name" FROM "users"

// Select all columns
db.selectFrom("users").selectAll().toSQL()

// With WHERE, ORDER BY, LIMIT, OFFSET
db.selectFrom("users")
  .select("id", "name")
  .where(({ age }) => age.gte(18))
  .orderBy("name")
  .limit(10)
  .offset(20)
  .toSQL()

// OFFSET without LIMIT is valid on every dialect. MySQL and SQLite print a
// maximum LIMIT (18446744073709551615 and -1) in front of it.
db.selectFrom("users").select("id").offset(20).toSQL()

// DISTINCT
db.selectFrom("users").select("name").distinct().toSQL()

// DISTINCT ON (PostgreSQL)
db.selectFrom("users")
  .selectAll()
  .distinctOn("dept")
  .orderBy("dept")
  .orderBy("salary", "DESC")
  .toSQL()
```

---

## INSERT

```ts
// Single row
db.insertInto("users").values({ name: "Alice", email: "alice@example.com" }).toSQL()

// Multiple rows
db.insertInto("users")
  .valuesMany([
    { name: "Alice", email: "a@b.com" },
    { name: "Bob", email: "b@b.com" },
  ])
  .toSQL()

// RETURNING
db.insertInto("users").values({ name: "Alice", email: "a@b.com" }).returningAll().toSQL()

// INSERT ... SELECT
const source = db.selectFrom("users").select("name", "email").build()
db.insertInto("archive").fromSelect(source).toSQL()

// DEFAULT VALUES
db.insertInto("users").defaultValues().toSQL()

// SQLite: INSERT OR IGNORE / INSERT OR REPLACE
db.insertInto("users").values({ name: "Alice" }).orIgnore().toSQL()
```

---

## UPDATE

```ts
// Basic update
db.update("users")
  .set({ active: false })
  .where(({ id }) => id.eq(1))
  .toSQL()

// SET with expression (mix values and expressions freely)
db.update("users")
  .set({ name: val("Anonymous") })
  .where(({ active }) => active.eq(false))
  .toSQL()

// UPDATE ... FROM (PostgreSQL)
db.update("users")
  .set({ name: "Bob" })
  .from("posts")
  .where(({ id }) => id.eq(1))
  .toSQL()

// UPDATE with JOIN (MySQL)
db.update("orders").set({ total: 0 }).innerJoin("users", onExpr).toSQL()

// RETURNING
db.update("users")
  .set({ active: false })
  .where(({ id }) => id.eq(1))
  .returningAll()
  .toSQL()

// ORDER BY + LIMIT (MySQL and SQLite only; PostgreSQL and MSSQL throw)
db.update("users").set({ active: false }).orderBy("id").limit(10).toSQL()
```

---

## DELETE

```ts
db.deleteFrom("users")
  .where(({ id }) => id.eq(1))
  .toSQL()

// RETURNING
db.deleteFrom("users")
  .where(({ id }) => id.eq(1))
  .returning("id")
  .toSQL()

// DELETE ... USING (PostgreSQL)
db.deleteFrom("orders").using("users").where(onExpr).toSQL()

// DELETE with JOIN (MySQL)
db.deleteFrom("orders")
  .innerJoin("users", onExpr)
  .where(({ id }) => id.eq(1))
  .toSQL()
```

---

## WHERE Conditions

`.where()` accepts three shapes:

```ts
// 1. Callback with typed column proxies (the original form)
.where(({ age }) => age.eq(25))

// 2. Three-arg kysely-style — same operator strings, same AST
//    (added in v0.0.15)
.where("age", "=", 25)
.where("name", "ilike", "%alice%")
.where("id", "in", [1, 2, 3])
.where("deleted_at", "is", null)

// 3. Raw Expression
.where(new Col<number>("age").eq(25))
```

Operators in the three-arg form: `=` `==` `!=` `<>` `<` `<=` `>` `>=` `like` `not like` `ilike` `not ilike` `in` `not in` `is` `is not`. The RHS type is narrowed per operator — `like` only accepts a string, `in` only an array, `is`/`is not` only `null`. The runtime guard turns the pre-v0.0.15 silent-drop case (`.where("col")` with a typo'd RHS) into a `TypeError` pointing at the callback form.

### Comparisons

```ts
.where(({ age }) => age.eq(25))        // = 25
.where(({ age }) => age.neq(0))        // != 0
.where(({ age }) => age.gt(18))        // > 18
.where(({ age }) => age.gte(18))       // >= 18
.where(({ age }) => age.lt(65))        // < 65
.where(({ age }) => age.lte(65))       // <= 65
```

### Pattern Matching

One `.like()` method — opts flip it to `NOT LIKE` / `ILIKE` / `NOT ILIKE`:

```ts
.where(({ name }) => name.like("%ali%"))                                // LIKE
.where(({ name }) => name.like("%bob%", { negate: true }))              // NOT LIKE
.where(({ name }) => name.like("%alice%", { insensitive: true }))       // ILIKE (PG)
.where(({ email }) => email.like("%spam%", { negate: true, insensitive: true }))  // NOT ILIKE
```

### Range & Lists

```ts
.where(({ age }) => age.between(18, 65))                              // BETWEEN
.where(({ age }) => age.between(0, 17, { negate: true }))             // NOT BETWEEN
.where(({ age }) => age.between(65, 18, { symmetric: true }))         // BETWEEN SYMMETRIC (PG)
.where(({ id }) => id.in([1, 2, 3]))                                  // IN
.where(({ id }) => id.in([99, 100], { negate: true }))                // NOT IN
```

### Null Checks

```ts
.where(({ bio }) => bio.isNull())                       // IS NULL
.where(({ email }) => email.isNull({ negate: true }))   // IS NOT NULL
```

### Null-Safe Comparisons

```ts
.where(({ age }) => age.distinctFrom(null))                     // IS DISTINCT FROM
.where(({ age }) => age.distinctFrom(25, { negate: true }))     // IS NOT DISTINCT FROM
```

### IN Subquery

```ts
const deptIds = db
  .selectFrom("departments")
  .select("id")
  .build()

  .where(({ dept_id }) => dept_id.in(deptIds)) // IN (SELECT ...)
  .where(({ dept_id }) => dept_id.in(deptIds, { negate: true })) // NOT IN (SELECT ...)
```

### Logical Combinators

```ts
// AND (variadic — 2 or more args)
.where(({ age, active }) =>
  and(age.gt(18), active.eq(true)),
)

// AND with 3+ conditions
.where(({ id, age, active }) =>
  and(id.gt(0), age.gt(18), active.eq(true)),
)

// OR (variadic)
.where(({ name, email }) =>
  or(name.like("%alice%"), email.like("%alice%")),
)

// NOT
.where(({ active }) => not(active.eq(true)))
```

### Multiple WHERE (implicit AND)

```ts
// Calling .where() multiple times ANDs conditions together
db.selectFrom("users")
  .select("id")
  .where(({ age }) => age.gt(18))
  .where(({ active }) => active.eq(true))
  .toSQL()
// WHERE ("age" > $1) AND ("active" = $2)
```

### Column-to-Column Comparisons

Column comparisons collapse into the same `.eq` / `.gt` / `.lt` methods — pass another `Col` instead of a value:

```ts
.where(({ price, cost }) => price.gt(cost))       // "price" > "cost"
.where(({ a, b }) => a.eq(b))                     // "a" = "b"
.where(({ a, b }) => a.neq(b))                    // "a" != "b"
.where(({ a, b }) => a.gte(b))                    // "a" >= "b"
.where(({ a, b }) => a.lt(b))                     // "a" < "b"
.where(({ a, b }) => a.lte(b))                    // "a" <= "b"
```

---

## Joins

```ts
// INNER JOIN
db.selectFrom("users")
  .innerJoin("posts", ({ users, posts }) => users.id.eq(posts.userId))
  .select("id", "title")
  .toSQL()

// LEFT JOIN — joined columns become nullable
db.selectFrom("users")
  .leftJoin("posts", ({ users, posts }) => users.id.eq(posts.userId))
  .toSQL()

// RIGHT JOIN
db.selectFrom("users")
  .rightJoin("posts", ({ users, posts }) => users.id.eq(posts.userId))
  .toSQL()

// FULL JOIN — both sides nullable
db.selectFrom("users")
  .fullJoin("posts", ({ users, posts }) => users.id.eq(posts.userId))
  .toSQL()

// CROSS JOIN
db.selectFrom("users").crossJoin("posts").toSQL()

// LATERAL JOINs (correlated subqueries)
db.selectFrom("users").innerJoinLateral(subquery, "recent_posts", onExpr).toSQL()

db.selectFrom("users").leftJoinLateral(subquery, "recent_posts", onExpr).toSQL()

db.selectFrom("users").crossJoinLateral(subquery, "latest").toSQL()
```

---

## Expressions

### Computed Columns

```ts
import { val, cast, unsafeRawExpr } from "sumak"

// Add a computed column with alias
db.selectFrom("users")
  .select({ greeting: val("hello") })
  .toSQL()

// Multiple expressions at once
db.selectFrom("users")
  .select({
    total: count(),
    greeting: val("hello"),
  })
  .toSQL()

// CAST
db.selectFrom("users")
  .select({ idAsText: cast(val(42), "text") })
  .toSQL()
```

### Arithmetic

Arithmetic combinators live under the `op` namespace. Use `Col` to reference
columns, or `val()` for literal operands:

```ts
import { Col, op, val } from "sumak"

db.selectFrom("orders")
  .select({ total: op.mul(new Col("price"), new Col("qty")) })
  .toSQL()
// ("price" * "qty") AS "total"

db.selectFrom("orders")
  .select({ adjusted: op.add(new Col("price"), val(10)) })
  .toSQL()

// op.add, op.sub, op.mul, op.div, op.mod, op.neg
```

### CASE / WHEN

```ts
import { case_, val } from "sumak"

db.selectFrom("users")
  .select({
    status: case_()
      .when(col.active.eq(true), val("active"))
      .when(col.active.eq(false), val("inactive"))
      .else_(val("unknown"))
      .end(),
  })
  .toSQL()
```

### JSON Operations

```ts
import { jsonRef, jsonAgg, toJson, jsonBuildObject } from "sumak"

// Access: ->  (JSON object), ->> (text value)
db.selectFrom("users")
  .select({ metaName: jsonRef(col.meta, "name", "->>") })
  .toSQL()

// JSON_AGG / TO_JSON
db.selectFrom("users")
  .select({ namesJson: jsonAgg(col.name) })
  .toSQL()

// JSON_BUILD_OBJECT
db.selectFrom("users")
  .select({ obj: jsonBuildObject(["name", col.name], ["age", col.age]) })
  .toSQL()
```

> For composable, type-tracked JSON navigation, see [JSON Optics](#json-optics).

### PostgreSQL Array Operators

Array operators live under the `arr` namespace. The left-hand side is a
column reference (via the callback proxy); only the array literal needs
`unsafeRawExpr`:

```ts
import { arr, unsafeRawExpr } from "sumak"

.where(({ tags }) => arr.contains(tags, unsafeRawExpr("ARRAY['sql']")))    // @>
.where(({ tags }) => arr.containedBy(tags, unsafeRawExpr("ARRAY[...]")))   // <@
.where(({ tags }) => arr.overlaps(tags, unsafeRawExpr("ARRAY['sql']")))    // &&
```

---

## Aggregates

```ts
import { count, countDistinct, sum, sumDistinct, avg, avgDistinct, min, max, coalesce } from "sumak"

db.selectFrom("users").select({ total: count() }).toSQL()
db.selectFrom("users")
  .select({ uniqueDepts: countDistinct(col.dept) })
  .toSQL()
db.selectFrom("orders")
  .select({ uniqueSum: sumDistinct(col.amount) })
  .toSQL()
db.selectFrom("orders")
  .select({ avgAmount: avg(col.amount) })
  .toSQL()

// COALESCE (variadic)
db.selectFrom("users")
  .select({ displayName: coalesce(col.nick, col.name, val("Anonymous")) })
  .toSQL()
```

### Aggregate with FILTER (PostgreSQL)

```ts
import { filter, count } from "sumak"

db.selectFrom("users")
  .select({ activeCount: filter(count(), activeExpr) })
  .toSQL()
// COUNT(*) FILTER (WHERE ...)
```

### Aggregate with ORDER BY

```ts
import { stringAgg, arrayAgg } from "sumak"

// STRING_AGG with ORDER BY
db.selectFrom("users")
  .select({ names: stringAgg(col.name, ", ", [{ expr: col.name, direction: "ASC" }]) })
  .toSQL()
// STRING_AGG("name", ', ' ORDER BY "name" ASC)

// ARRAY_AGG
db.selectFrom("users")
  .select({ ids: arrayAgg(col.id) })
  .toSQL()
```

---

## Window Functions

```ts
import { over, win, count, sum } from "sumak"

const { rowNumber, rank, denseRank, lag, lead, ntile } = win

// ROW_NUMBER — number rows within each dept, highest salary first
db.selectFrom("employees")
  .select({
    rn: over(rowNumber(), (w) => w.partitionBy("dept").orderBy("salary", "DESC")),
  })
  .toSQL()

// RANK / DENSE_RANK
over(rank(), (w) => w.orderBy("score", "DESC"))
over(denseRank(), (w) => w.orderBy("score", "DESC"))

// Running total with frame
over(sum(col.amount), (w) =>
  w
    .partitionBy("userId")
    .orderBy("createdAt")
    .rows({ type: "unbounded_preceding" }, { type: "current_row" }),
)

// RANGE / GROUPS frames
over(count(), (w) =>
  w.orderBy("salary").range({ type: "preceding", value: 100 }, { type: "following", value: 100 }),
)

// LAG / LEAD / NTILE
over(lag(col.price, 1), (w) => w.orderBy("date"))
over(lead(col.price, 1), (w) => w.orderBy("date"))
over(ntile(4), (w) => w.orderBy("salary", "DESC"))

// Named WINDOW — register a spec once on the SELECT, reference it from
// multiple OVER calls. SQL:2003 idiom; supported on PG / MySQL / SQLite.
// MSSQL has no `WINDOW` clause and throws at compile time.
db.selectFrom("sales")
  .window("w", (b) => b.partitionBy("region").orderBy("date"))
  .select({
    rn: over(rowNumber(), "w"),
    running: over(sum(col.amount), "w"),
  })
// → SELECT ROW_NUMBER() OVER "w", SUM("amount") OVER "w" FROM "sales"
//   WINDOW "w" AS (PARTITION BY "region" ORDER BY "date" ASC)

// Window inheritance: w2 extends w
db.selectFrom("sales")
  .window("w", (b) => b.partitionBy("region"))
  .window("w2", (b) => b.orderBy("date"), { from: "w" })
  .select({ r: over(rank(), "w2") })
// → WINDOW "w" AS (PARTITION BY "region"),
//   "w2" AS ("w" ORDER BY "date" ASC)
```

---

## SQL Functions

### String

String functions live under the `str` namespace:

```ts
import { str, val } from "sumak"

str.upper(col.name) // UPPER("name")
str.lower(col.email) // LOWER("email")
str.concat(col.first, val(" "), col.last) // CONCAT(...)
str.substring(col.name, 1, 3) // SUBSTRING("name", 1, 3)
str.trim(col.name) // TRIM("name")
str.length(col.name) // LENGTH("name")
```

### Numeric

Numeric/math functions live under the `num` namespace:

```ts
import { num } from "sumak"

num.abs(col.balance) // ABS("balance")
num.round(col.price, 2) // ROUND("price", 2)
num.ceil(col.amount) // CEIL("amount")
num.floor(col.amount) // FLOOR("amount")
num.greatest(col.a, col.b) // GREATEST("a", "b")
num.least(col.a, col.b) // LEAST("a", "b")
```

### Conditional

```ts
import { nullif, coalesce } from "sumak"

nullif(col.age, val(0)) // NULLIF("age", 0)
coalesce(col.nick, col.name, val("Anonymous")) // COALESCE(...)
```

### Date/Time

```ts
import { now, currentTimestamp } from "sumak"

now() // NOW()
currentTimestamp() // CURRENT_TIMESTAMP()
```

---

## Subqueries

### EXISTS / NOT EXISTS

```ts
import { exists, notExists } from "sumak"

db.selectFrom("users")
  .where(() =>
    exists(
      db
        .selectFrom("posts")
        .where(({ userId }) => userId.eq(1))
        .build(),
    ),
  )
  .toSQL()
```

### Derived Tables (Subquery in FROM)

```ts
const sub = db
  .selectFrom("users")
  .select("id", "name")
  .where(({ age }) => age.gt(18))

db.selectFromSubquery(sub, "adults").selectAll().toSQL()
// SELECT * FROM (SELECT ...) AS "adults"
```

### IN Subquery

```ts
const deptIds = db.selectFrom("departments").select("id").build()

db.selectFrom("users")
  .where(({ dept_id }) => dept_id.in(deptIds))
  .toSQL()
```

---

## Set Operations

```ts
const active = db
  .selectFrom("users")
  .select("id")
  .where(({ active }) => active.eq(true))
const premium = db
  .selectFrom("users")
  .select("id")
  .where(({ tier }) => tier.eq("premium"))

active.union(premium).toSQL() // UNION
active.unionAll(premium).toSQL() // UNION ALL
active.intersect(premium).toSQL() // INTERSECT
active.intersectAll(premium).toSQL() // INTERSECT ALL
active.except(premium).toSQL() // EXCEPT
active.exceptAll(premium).toSQL() // EXCEPT ALL
```

---

## CTEs (WITH)

`.with()` accepts either a raw `SelectNode` or a builder directly — no manual
`.build()` at the call site:

```ts
const activeUsers = db.selectFrom("users").where(({ active }) => active.eq(true))

// Builder form (preferred)
db.selectFrom("users").with("active_users", activeUsers).toSQL()

// Raw SelectNode form also works
db.selectFrom("users").with("active_users", activeUsers.build()).toSQL()

// Recursive CTE
db.selectFrom("categories").with("tree", recursiveQuery, { recursive: true }).toSQL()
```

Available on every DML builder: `selectFrom`, `insertInto`, `update`,
`deleteFrom`, `mergeInto`.

---

## Conditional / Dynamic Queries

### `$if()` — conditional clause

```ts
const withFilter = true
const withOrder = false

db.selectFrom("users")
  .select("id", "name")
  .$if(withFilter, (qb) => qb.where(({ age }) => age.gt(18)))
  .$if(withOrder, (qb) => qb.orderBy("name"))
  .toSQL()
// WHERE applied, ORDER BY skipped
```

### `$call()` — reusable query fragments

```ts
const withPagination = (qb) => qb.limit(10).offset(20)
const onlyActive = (qb) => qb.where(({ active }) => active.eq(true))

db.selectFrom("users").select("id", "name").$call(onlyActive).$call(withPagination).toSQL()
```

### `clear*()` — reset clauses

```ts
db.selectFrom("users")
  .select("id")
  .orderBy("name")
  .clearOrderBy() // removes ORDER BY
  .orderBy("id", "DESC") // re-add different order
  .toSQL()
```

Available: `clearWhere()`, `clearOrderBy()`, `clearLimit()`, `clearOffset()`, `clearGroupBy()`, `clearHaving()`, `clearSelect()`.

---

## Cursor Pagination

```ts
// Forward pagination (after cursor)
db.selectFrom("users")
  .select("id", "name")
  .cursorPaginate({ column: "id", after: 42, pageSize: 20 })
  .toSQL()
// SELECT "id", "name" FROM "users" WHERE ("id" > $1) ORDER BY "id" ASC LIMIT 21
// params: [42] — pageSize + 1 for hasNextPage detection

// Backward pagination (before cursor)
db.selectFrom("users")
  .select("id", "name")
  .cursorPaginate({ column: "id", before: 100, pageSize: 20 })
  .toSQL()
// WHERE ("id" < $1) ORDER BY "id" DESC LIMIT 21

// First page (no cursor)
db.selectFrom("users").select("id", "name").cursorPaginate({ column: "id", pageSize: 20 }).toSQL()
// LIMIT 21

// With existing WHERE — ANDs together
db.selectFrom("users")
  .select("id", "name")
  .where(({ active }) => active.eq(true))
  .cursorPaginate({ column: "id", after: lastId, pageSize: 20 })
  .toSQL()
```

---

## Raw SQL

### `sql` tagged template

```ts
import { sql } from "sumak"

// Primitives are parameterized
sql`SELECT * FROM users WHERE name = ${"Alice"}`
// params: ["Alice"]

// Expressions are inlined
sql`SELECT * FROM users WHERE active = ${val(true)}`
// → ... WHERE active = TRUE

// Helpers
sql`SELECT ${sql.ref("id")} FROM ${sql.table("users", "public")}`
// → SELECT "id" FROM "public"."users"

// In queries
db.selectFrom("users")
  .select({ today: sql`CURRENT_DATE` })
  .toSQL()
```

### `unsafeRawExpr()` escape hatch

> ⚠️ **Warning:** `unsafeRawExpr` embeds its string argument directly into
> the emitted SQL with **no validation or parameterization**. Never pass
> user input — doing so opens a SQL injection vector. Reserve this for
> constant strings (column names, SQL keywords, `ARRAY[...]` literals).
> For a dynamic function call with parameterized arguments, prefer
> `unsafeSqlFn(name, ...args)` which only lets you pick the function
> name while still parameterizing the args.

```ts
import { unsafeRawExpr } from "sumak"

// In WHERE
db.selectFrom("users")
  .where(() => unsafeRawExpr<boolean>("age > 18"))
  .toSQL()

// In SELECT
db.selectFrom("users")
  .select({ year: unsafeRawExpr<number>("EXTRACT(YEAR FROM created_at)") })
  .toSQL()
```

---

## ON CONFLICT / Upsert

A single `.onConflict({ ... })` method handles every PostgreSQL conflict scenario. Exactly one of `columns` or `constraint` is required; `do` picks the action.

```ts
// ON CONFLICT (email) DO NOTHING
db.insertInto("users")
  .values({ name: "Alice", email: "a@b.com" })
  .onConflict({ columns: ["email"], do: "nothing" })
  .toSQL()

// ON CONFLICT (email) DO UPDATE — with Expression values
db.insertInto("users")
  .values({ name: "Alice", email: "a@b.com" })
  .onConflict({
    columns: ["email"],
    do: { update: [{ column: "name", value: val("Updated") }] },
  })
  .toSQL()

// ON CONFLICT (email) DO UPDATE — with plain object (auto-parameterized)
db.insertInto("users")
  .values({ name: "Alice", email: "a@b.com" })
  .onConflict({ columns: ["email"], do: { update: { name: "Alice Updated" } } })
  .toSQL()

// ON CONFLICT ON CONSTRAINT name DO NOTHING
db.insertInto("users")
  .values({ name: "Alice", email: "a@b.com" })
  .onConflict({ constraint: "users_email_key", do: "nothing" })
  .toSQL()

// MySQL: ON DUPLICATE KEY UPDATE
db.insertInto("users")
  .values({ name: "Alice" })
  .onDuplicateKeyUpdate([{ column: "name", value: val("Alice") }])
  .toSQL()
```

---

## MERGE (SQL:2003)

```ts
db.mergeInto("users", {
  source: "staging",
  alias: "s", // optional; defaults to source name
  on: ({ target, source }) => target.id.eq(source.id),
})
  .whenMatchedThenUpdate({ name: "updated" })
  .whenNotMatchedThenInsert({ name: "Alice", email: "a@b.com" })
  .toSQL()

// Conditional delete
db.mergeInto("users", {
  source: "staging",
  on: ({ target, source }) => target.id.eq(source.id),
})
  .whenMatchedThenDelete()
  .toSQL()
```

---

## Row Locking

One `.lock({ ... })` method handles every row-lock combination.

```ts
db.selectFrom("users").select("id").lock({ mode: "update" }).toSQL() // FOR UPDATE
db.selectFrom("users").select("id").lock({ mode: "share" }).toSQL() // FOR SHARE
db.selectFrom("users").select("id").lock({ mode: "no_key_update" }).toSQL() // FOR NO KEY UPDATE (PG)
db.selectFrom("users").select("id").lock({ mode: "key_share" }).toSQL() // FOR KEY SHARE (PG)

// Modifiers (mutually exclusive — both at once throws)
db.selectFrom("users").select("id").lock({ mode: "update", skipLocked: true }).toSQL() // SKIP LOCKED
db.selectFrom("users").select("id").lock({ mode: "update", noWait: true }).toSQL() // NOWAIT

// Restrict the lock to specific tables in a join (PG `FOR UPDATE OF`)
db.selectFrom("users")
  .innerJoin("posts", ({ users, posts }) => users.id.eq(posts.userId))
  .select("id")
  .lock({ mode: "update", of: ["users"] })
  .toSQL()
// FOR UPDATE OF "users"
```

**Dialect support**

| Feature                                 | PG  |  MySQL  | SQLite | MSSQL |
| --------------------------------------- | :-: | :-----: | :----: | :---: |
| `mode: "update"` / `"share"`            | ✅  |   ✅    |   ❌   |  ❌   |
| `mode: "no_key_update"` / `"key_share"` | ✅  |   ❌    |   ❌   |  ❌   |
| `skipLocked` / `noWait`                 | ✅  | ✅ (8+) |   ❌   |  ❌   |
| `of: [...]` (PG `FOR UPDATE OF`)        | ✅  |   ❌    |   ❌   |  ❌   |

SQLite and MSSQL throw `UnsupportedDialectFeatureError` on any `.lock({...})`.
On MSSQL, use table hints (e.g. `WITH (UPDLOCK)`) instead.

---

## EXPLAIN

```ts
db.selectFrom("users").select("id").explain().toSQL()
// EXPLAIN SELECT "id" FROM "users"

db.selectFrom("users").select("id").explain({ analyze: true }).toSQL()
// EXPLAIN ANALYZE SELECT ...

db.selectFrom("users").select("id").explain({ format: "JSON" }).toSQL()
// EXPLAIN (FORMAT JSON) SELECT ...
```

---

## Schema Builder (DDL)

The schema builder generates DDL SQL (CREATE, ALTER, DROP). It is separate from the query builder — you use `db.compileDDL(node)` to compile DDL nodes.

### CREATE TABLE

```ts
db.schema
  .createTable("users")
  .ifNotExists()
  .addColumn("id", "serial", (c) => c.primaryKey())
  .addColumn("name", "varchar(255)", (c) => c.notNull())
  .addColumn("email", "varchar", (c) => c.unique().notNull())
  .addColumn("active", "boolean", (c) => c.defaultTo(ast.lit(true)))
  .build()

// Foreign key with ON DELETE CASCADE
db.schema
  .createTable("posts")
  .addColumn("id", "serial", (c) => c.primaryKey())
  .addColumn("user_id", "integer", (c) => c.notNull().references("users", "id").onDelete("CASCADE"))
  .build()

// Composite primary key
db.schema
  .createTable("order_items")
  .addColumn("order_id", "integer")
  .addColumn("product_id", "integer")
  .addPrimaryKeyConstraint("pk_order_items", ["order_id", "product_id"])
  .build()
```

### ALTER TABLE

```ts
db.schema
  .alterTable("users")
  .addColumn("age", "integer", (c) => c.notNull())
  .build()

db.schema.alterTable("users").dropColumn("age").build()
db.schema.alterTable("users").renameColumn("name", "full_name").build()
db.schema.alterTable("users").renameTo("people").build()

db.schema
  .alterTable("users")
  .alterColumn("age", { type: "set_data_type", dataType: "bigint" })
  .build()
db.schema.alterTable("users").alterColumn("name", { type: "set_not_null" }).build()
```

### CREATE INDEX

```ts
db.schema.createIndex("idx_users_name").on("users").column("name").build()
db.schema.createIndex("uq_email").unique().on("users").column("email").build()

// Multi-column with direction
db.schema
  .createIndex("idx_multi")
  .on("users")
  .column("last_name", "ASC")
  .column("age", "DESC")
  .build()

// GIN index (PG)
db.schema.createIndex("idx_tags").on("posts").column("tags").using("gin").build()

// Partial index
db.schema
  .createIndex("idx_active")
  .on("users")
  .column("email")
  .where(unsafeRawExpr("active = true"))
  .build()
```

### CREATE VIEW

```ts
db.schema.createView("active_users").asSelect(selectQuery).build()
db.schema.createView("stats").materialized().asSelect(selectQuery).build()
db.schema.createView("my_view").orReplace().columns("id", "name").asSelect(selectQuery).build()
```

### DROP

```ts
db.schema.dropTable("users").ifExists().cascade().build()
db.schema.dropIndex("idx_name").ifExists().build()
db.schema.dropView("my_view").materialized().ifExists().build()
```

### Auto-Generate from Schema

The schema you pass to `sumak({ tables })` can auto-generate CREATE TABLE SQL:

```ts
const db = sumak({
  dialect: pgDialect(),
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      email: text().notNull(),
    },
    posts: {
      id: serial().primaryKey(),
      title: text().notNull(),
      userId: integer().references("users", "id"),
    },
  },
})

const ddl = db.generateDDL()
// [
//   { sql: 'CREATE TABLE "users" ("id" serial PRIMARY KEY NOT NULL, "name" text NOT NULL, "email" text NOT NULL)', params: [] },
//   { sql: 'CREATE TABLE "posts" ("id" serial PRIMARY KEY NOT NULL, "title" text NOT NULL, "userId" integer REFERENCES "users"("id"))', params: [] },
// ]

// With IF NOT EXISTS
const safeDDL = db.generateDDL({ ifNotExists: true })
```

`generateDDL()` also keeps composite keys, checks, generated columns and expression
defaults, and returns a `CREATE INDEX` statement after each table for the indexes it
declares.

**Column types per dialect.** DDL prints each database's own type. PostgreSQL uses the
factory's name; where another database needs something else:

| Factory                | SQLite    | MySQL                 | SQL Server                       |
| ---------------------- | --------- | --------------------- | -------------------------------- |
| `serial` / `bigserial` | `integer` | `serial`              | `int` / `bigint` `IDENTITY(1,1)` |
| `boolean`              | as is     | as is                 | `bit`                            |
| `text`                 | as is     | as is, not as a key   | `nvarchar(max)`, not as a key    |
| `varchar(n)`           | as is     | as is                 | `nvarchar(n)`                    |
| `timestamp`            | as is     | as is                 | `datetime2`                      |
| `timestamptz`          | as is     | `timestamp` (to 2038) | `datetimeoffset`                 |
| `uuid`                 | `text`    | `char(36)`            | `uniqueidentifier`               |
| `json` / `jsonb`       | `text`    | `json`                | `nvarchar(max)`                  |
| `bytea`                | `blob`    | `longblob`            | `varbinary(max)`                 |
| `interval`             | throws    | throws                | throws                           |

A unique, primary key or indexed `text` column throws on MySQL and SQL Server: use
`varchar(n)`. A type name that no factory produces is printed as written.

> Compile any DDL node: `db.compileDDL(node)` returns `{ sql, params }`.

---

## Full-Text Search

Dialect-aware — same API, different SQL per dialect:

```ts
import { textSearch, val } from "sumak"

// PostgreSQL: to_tsvector("name") @@ to_tsquery('alice')
db.selectFrom("users")
  .where(({ name }) => textSearch([name.toExpr()], val("alice")))
  .toSQL()

// MySQL: MATCH(`name`) AGAINST(? IN BOOLEAN MODE)
// SQLite: ("name" MATCH ?)
// MSSQL: CONTAINS(([name]), @p0)
```

---

## Temporal Tables (SQL:2011)

```ts
// Point-in-time query
db.selectFrom("users")
  .forSystemTime({ kind: "as_of", timestamp: ast.lit("2024-01-01") })
  .toSQL()

// Time range
db.selectFrom("users")
  .forSystemTime({ kind: "between", start: ast.lit("2024-01-01"), end: ast.lit("2024-12-31") })
  .toSQL()

// Full history
db.selectFrom("users").forSystemTime({ kind: "all" }).toSQL()
```

Modes: `as_of`, `from_to`, `between`, `contained_in`, `all`.

---

## JSON Optics

Composable, type-tracked JSON column navigation. Each `.at()` step tracks the type at that level.

```ts
import { jsonCol } from "sumak"

// Navigate into JSON: -> (returns JSON), ->> (returns text)
db.selectFrom("users")
  .select({ city: jsonCol("data").at("address").at("city").asText() })
  .toSQL()
// SELECT "data"->'address'->>'city' AS "city" FROM "users"

// Text extraction: ->> (returns text)
db.selectFrom("users")
  .select({ metaName: jsonCol("meta").text("name") })
  .toSQL()
// SELECT "meta"->>'name' AS "metaName" FROM "users"

// PG path operators: #> and #>>
jsonCol("data").atPath("address.city") // #>  (returns JSON)
jsonCol("data").textPath("address.city") // #>> (returns text)

// With table prefix
jsonCol("data", "users").at("settings").asText()
```

Type-safe with generics:

```ts
interface UserProfile {
  address: { city: string; zip: string }
  preferences: { theme: string }
}

// Type narrows at each level
jsonCol<UserProfile>("profile")
  .at("address") // JsonOptic<{ city: string; zip: string }>
  .at("city") // JsonOptic<string>
  .asText() // JsonExpr<string>
```

---

## Compiled Queries

**Writing a query and running one are two different phases, and this is where
you say so.** A query's shape is fixed where you type it; only the values change
per request. Compile it once, at module load, and a request does nothing but
fill in the parameters.

Measured on a Linux x86-64 laptop, Node 24, for the same query:

| path                                 | per call |
| ------------------------------------ | -------: |
| `.toSQL()` — rebuilds and recompiles | ~3,200ns |
| `.toCompiled()` — no parameters      |   ~6.7ns |
| `.toCompiled()` — one parameter      |   ~5.8ns |
| `.toCompiled()` — two parameters     |  ~12.1ns |

Everything the pipeline does — plugin transforms, hooks, normalization,
optimization, printing — happens once, when the query is compiled. Nothing is
left for the request but building the parameter array.

It also buys something the numbers above do not show, and this is the larger
half. A compiled query's SQL text is fixed, so it is sent to PostgreSQL as a
**named prepared statement** — parsed and planned once per connection, then
reused. Against pglite the same query costs 243µs prepared and 303µs not, and
that 60µs is twenty times what compiling ever cost. Nothing is required to opt
in: `.toCompiled()` carries a `statementName` and `sumak/drivers/pg` uses it.
Drivers that cannot keep prepared statements ignore it.

Measured end to end, a single query against a local engine shows no difference
— ~330µs either way — because the compile it removes is ~1% of that. The split
pays on a cold start, under CPU pressure, and through the plan reuse above.

Reach for `.toSQL()` when the query's shape genuinely varies per request, and
for `.toCompiled()` everywhere else.

### `.toCompiled()` — chainable form (preferred)

Every builder has a `.toCompiled<P>()` method that ends the chain and returns
a reusable query function:

```ts
import { placeholder } from "sumak"

const findUser = db
  .selectFrom("users")
  .select("id", "name")
  .where(({ id }) => id.eq(placeholder("userId")))
  .toCompiled<{ userId: number }>()

findUser({ userId: 42 })
// → { sql: 'SELECT "id", "name" FROM "users" WHERE "id" = $1', params: [42] }

findUser({ userId: 99 })
// → { sql: 'SELECT "id", "name" FROM "users" WHERE "id" = $1', params: [99] }

findUser.sql // pre-baked SQL string

// It runs, too — the fast path is not the inconvenient one:
await findUser.many({ userId: 42 }) // rows
await findUser.one({ userId: 42 }) // one row, or throws
await findUser.first({ userId: 42 }) // one row, or null
await renameUser.run({ id: 1, newName: "ada" }) // rows affected

// Also works on UPDATE / INSERT / DELETE:
const renameUser = db
  .update("users")
  .set({ name: placeholder("newName") })
  .where(({ id }) => id.eq(placeholder("id")))
  .toCompiled<{ id: number; newName: string }>()
```

### Inside a transaction

A compiled query captures the instance it was built from — that is what lets it
run itself. A transaction holds its own connection, so a query compiled outside
one would send its statement down the pool and commit while the transaction
around it rolls back. Bind it first:

```ts
const addUser = db.insertInto("users").values({ … }).toCompiled<Args>()

await db.transaction(async (tx) => {
  await tx.prepared(addUser).run({ … }) // on the transaction's connection
})
```

`tx.prepared(...)` compiles the SQL again for that instance — once, not per
call — and leaves the original untouched. Compiling inside the transaction
block works too; `prepared` exists so a query defined at module load can be
reused there.

### `compileQuery()` — functional form

For working with raw AST nodes:

```ts
import { compileQuery, placeholder } from "sumak"

const findUser = compileQuery<{ userId: number }>(
  db
    .selectFrom("users")
    .select("id", "name")
    .where(({ id }) => id.eq(placeholder("userId")))
    .build(),
  db.printer(),
)
```

---

## Functions and Triggers

Database infrastructure written as typed code, so it lives in the repository
with everything else instead of in `.sql` files a deploy script has to remember
to run ([#91](https://github.com/productdevbook/sumak/issues/91)).

An expression body is one `RETURN`:

```ts
import { arg, createFunction, val } from "sumak"
import { op } from "sumak"

const computeTaxes = createFunction("compute_taxes")
  .args({ price: arg("numeric"), tax: arg("numeric", { default: val(0.2) }) })
  .returns("numeric")
  .body(({ price, tax }) => op.mul(price, op.add(val(1), tax)))
  .build()

// CREATE FUNCTION "compute_taxes"("price" numeric, "tax" numeric DEFAULT 0.2)
//   RETURNS numeric LANGUAGE sql AS $$ SELECT ("price" * (1 + "tax")) $$

db.selectFrom("orders").select({ total: computeTaxes.call({ price: col.amount }) })
```

`.plpgsql()` gives the body branches, loops and variables:

```ts
import { ast, op } from "sumak"

const computeTotal = createFunction("compute_total")
  .args({ price: arg("integer"), quantity: arg("integer") })
  .returns("integer")
  .orReplace()
  .plpgsql((b, { price, quantity }) => {
    b.if(ast.lte(quantity.node, ast.lit(0)), (t) =>
      t.raise("exception", "quantity must be positive"),
    )
    b.return(op.mul(price, quantity))
  })
```

The block covers `DECLARE`, assignment, `IF` / `ELSIF` / `ELSE`, `WHILE`, `FOR`
over a range or a query, bare `LOOP`, `EXIT` and `CONTINUE` with `WHEN`, `RAISE`
with `USING`, `PERFORM`, embedded statements, nested blocks, and `RETURN` /
`RETURN NEXT` / `RETURN QUERY`.

A trigger function gets the row plpgsql puts in scope:

```ts
import { createTrigger, triggerScope } from "sumak"

const t = triggerScope<{ id: number; name: string; price: number }>(["id", "name", "price"])

const guardPrice = createFunction("guard_price")
  .returns("trigger")
  .orReplace()
  .plpgsql((b) => {
    b.if(ast.lte(t.new.price.node, ast.lit(0)), (x) =>
      x.raise("exception", "price must be positive"),
    )
    b.return(ast.col("new"))
  })

const trigger = createTrigger("products_guard")
  .on("products")
  .before("INSERT")
  .forEachRow()
  .executeFunction("guard_price")
```

`t.new` / `t.old` are the row before and after, `t.op` is `TG_OP`, and `t.table`
/ `t.schema` are `TG_TABLE_NAME` / `TG_TABLE_SCHEMA`. They are emitted in lower
case because plpgsql folds unquoted identifiers down — a quoted `"NEW"` is a
different name and resolves to nothing.

Two things worth knowing:

- A statement embedded in a body may not carry parameters. Inside `$$ … $$` a
  placeholder names one of the function's own arguments, so a bound value would
  point at the wrong thing; reference the argument or a declared variable by
  name instead. sumak refuses at compile time rather than emitting it.
- A plpgsql body is a string literal to the outer parser, so a malformed body
  creates the function and fails when it is called. sumak's own tests run every
  function against a real engine for that reason, and yours should too.

PostgreSQL only. MySQL and MSSQL have functions with divergent grammar; SQLite
has none.

## Query Optimization

sumak automatically normalizes and optimizes queries through two new pipeline layers.

### Normalization (NbE)

Enabled by default. Reduces expressions to canonical form:

- **Flatten AND/OR:** `(a AND (b AND c))` → `(a AND b AND c)`
- **Deduplicate literals:** `a = 1 AND b = 2 AND a = 1` → `a = 1 AND b = 2`.
  Parameters are never deduplicated, even when two of them hold the same value:
  collapsing them would make the emitted SQL a function of what the caller
  passed, and one call site emitting several SQL texts costs the database its
  prepared-statement plan.
- **Simplify tautologies:** `x AND true` → `x`, `x OR false` → `x`
- **Constant folding:** `1 + 2` → `3`
- **Double negation:** `NOT NOT x` → `x`
- **Comparison normalization:** `1 = x` → `x = 1`

### Optimization (Rewrite Rules)

Built-in rules applied after normalization:

- **Predicate pushdown:** Moves WHERE conditions into JOIN ON when they reference a single table
- **Subquery flattening:** `SELECT * FROM (SELECT * FROM t)` → `SELECT * FROM t`
- **WHERE true removal:** Cleans up `WHERE true` left by plugins

### Configuration

```ts
// Default: both enabled
const db = sumak({ dialect: pgDialect(), tables: { ... } })

// Disable normalization
const db = sumak({ dialect: pgDialect(), normalize: false, tables: { ... } })

// Disable optimization
const db = sumak({ dialect: pgDialect(), optimizeQueries: false, tables: { ... } })
```

### Custom Rewrite Rules

```ts
import { createRule } from "sumak"

const defaultLimit = createRule({
  name: "default-limit",
  match: (node) => node.type === "select" && !node.limit,
  apply: (node) => ({ ...node, limit: { type: "literal", value: 1000 } }),
})

const db = sumak({
  dialect: pgDialect(),
  rules: [defaultLimit],
  tables: { ... },
})
```

`rules` run in addition to the built-in ones, and only while `optimizeQueries` is not `false`. Rules are applied bottom-up until a fixpoint (no more changes). Max 10 iterations by default.

---

## Plugins

Plugins are plain factory functions — no `new`, no class imports.

### withSchema

```ts
const db = sumak({
  plugins: [withSchema("public")],
  ...
})
// SELECT * FROM "public"."users"
```

### softDelete

The plugin is **filter-only** — it adds `WHERE deleted_at IS NULL` to every SELECT and UPDATE on configured tables. **DELETE is left untouched**: calling `db.deleteFrom()` still performs a hard DELETE. For soft delete writes, use the explicit `db.softDelete(table)` / `db.restore(table)` builders below.

```ts
const db = sumak({
  plugins: [softDelete({ tables: ["users"] })],
  ...
})

db.selectFrom("users").toSQL()
// SELECT * FROM "users" WHERE "deleted_at" IS NULL

db.update("users").set({ name: "Bob" }).where(({ id }) => id.eq(1)).toSQL()
// UPDATE "users" SET "name" = $1 WHERE ("id" = $2) AND "deleted_at" IS NULL

// Hard delete still works — no silent rewrite:
db.deleteFrom("users").where(({ id }) => id.eq(1)).toSQL()
// DELETE FROM "users" WHERE ("id" = $1)
```

#### Explicit soft delete / restore

```ts
// Soft delete — race-safe (AND deleted_at IS NULL prevents double-toggle):
db.softDelete("users")
  .where(({ id }) => id.eq(1))
  .toSQL()
// UPDATE "users" SET "deleted_at" = CURRENT_TIMESTAMP
// WHERE ("id" = $1) AND "deleted_at" IS NULL

// Restore — only affects currently-deleted rows:
db.restore("users")
  .where(({ id }) => id.eq(1))
  .toSQL()
// UPDATE "users" SET "deleted_at" = NULL
// WHERE ("id" = $1) AND "deleted_at" IS NOT NULL
```

#### Bypass with `.includeDeleted()` / `.onlyDeleted()`

```ts
db.selectFrom("users").includeDeleted().toSQL()
// SELECT * FROM "users"   — no filter

db.selectFrom("users").onlyDeleted().toSQL()
// SELECT * FROM "users" WHERE "deleted_at" IS NOT NULL

db.update("users").set({ ... }).includeDeleted().toSQL()
// Targets deleted rows too (admin operations).
```

#### Column name & boolean flag

```ts
// Custom column:
softDelete({ tables: ["users"], column: "removed_at" })

// Boolean flag — WHERE deleted = FALSE / SET deleted = TRUE
// Faster to index on some databases; Hibernate 6.4-style.
softDelete({ tables: ["users"], flag: "boolean", column: "deleted" })
```

#### Caveats

- ⚠ **Soft delete does not cascade.** If a user has posts, soft-deleting the user leaves posts visible. Handle cascades at the application layer or via DB triggers.
- ⚠ **Unique constraint + soft delete**: `UNIQUE(email)` will break if you soft-delete then re-insert the same email. Use a partial unique index (sumak cannot generate it):
  ```sql
  CREATE UNIQUE INDEX users_email_active ON users(email) WHERE deleted_at IS NULL;
  ```
- `db.softDelete()` / `db.restore()` also run: with a driver they have `exec()`, `many()`, `one()` and `first()` (use `.returningAll()` for rows).
- `softDelete` / `restore` require the plugin to be registered for the table — they throw an explicit error otherwise.
- The predicate is qualified (`"users"."deleted_at"`) when several tables are in scope.
- Only INNER joins of a soft-delete table get the filter; LEFT, RIGHT and FULL joins are left alone (filter them in `WHERE`).
- **Not covered:** the extra table of `UPDATE … FROM`. `softDelete` is not a security boundary; use `multiTenant` or `caslAuthz` for that.

### audit

```ts
// Auto-inject created_at/updated_at timestamps
const db = sumak({
  plugins: [audit({ tables: ["users"] })],
  ...
})

db.insertInto("users").values({ name: "Alice" }).toSQL()
// INSERT INTO "users" ("name", "created_at", "updated_at") VALUES ($1, NOW(), NOW())

db.update("users").set({ name: "Bob" }).where(({ id }) => id.eq(1)).toSQL()
// UPDATE "users" SET "name" = $1, "updated_at" = NOW() WHERE ...
```

### multiTenant

A listed table is filtered wherever it occurs in a statement, or compilation throws.

```ts
// Use a callback for per-request tenant resolution:
const db = sumak({
  plugins: [
    multiTenant({
      tables: ["users", "posts"],
      tenantId: () => getCurrentTenantId(),  // called per query
    }),
  ],
  ...
})

db.selectFrom("users").select("id").toSQL()
// SELECT "id" FROM "users" WHERE ("tenant_id" = $1)

db.insertInto("users").values({ name: "Alice" }).toSQL()
// INSERT INTO "users" ("name", "tenant_id") VALUES ($1, $2)
```

Options: `column` (default `"tenant_id"`) and `strict` (default `false`).

**Where the filter goes**

- **FROM and every JOIN, independently.** A listed table is scoped even when it is joined to an unlisted one. INNER and LEFT joins get the predicate in `ON`. RIGHT, FULL and CROSS joins, and a FROM that a RIGHT or FULL join preserves, use a derived table: `(SELECT * FROM "t" WHERE "t"."tenant_id" = $1) AS "t"`.
- **UPDATE … FROM / joins, DELETE … USING / joins.** The target and every listed table are filtered.
- **INSERT.** The tenant column is added, also to `INSERT … SELECT` and `DEFAULT VALUES`. `INSERT … SELECT` needs a column list.
- **Upsert.** `ON CONFLICT DO UPDATE` and `ON DUPLICATE KEY UPDATE` change only the tenant's own rows.
- **MERGE.** A listed source is filtered before matching. A listed target gets the predicate in `ON`, and `WHEN NOT MATCHED BY SOURCE` branches carry it too.

**`RowScopeError`** is thrown at compile time when:

- a value written to the tenant column (INSERT, `UPDATE SET`, `DO UPDATE SET`, MERGE) is not the current tenant id;
- the statement is `INSERT OR REPLACE` on a listed table;
- `INSERT … SELECT *`, or a SELECT whose column count differs from the insert columns, targets a listed table;
- an INSERT has no column list;
- a listed `UPDATE … FROM` / `DELETE … USING` table is followed by a RIGHT or FULL join.

It has `plugin`, `table` and `reason` fields and extends `SecurityError`.

**Strict mode.** With `strict: true`, a SELECT that mixes a listed table and an unlisted one throws `CrossTenantJoinError`, whichever of the two is in FROM and whichever is joined. Opt out for one query with `.crossTenant({ reason })`; the listed tables stay filtered. Without `strict`, an unlisted table in the same query is not filtered, so leave it unlisted only if it holds shared data.

```ts
const db = sumak({
  plugins: [multiTenant({ tables: ["orders"], tenantId: () => tid, strict: true })],
  ...
})

db.selectFrom("orders")
  .leftJoin("currency_rates", ({ orders, currency_rates }) =>
    orders.currency.eq(currency_rates.code),
  )
  .crossTenant({ reason: "currency_rates is global reference data" })
  .toSQL()
```

**`db.printer()`** runs the whole pipeline (plugins and hooks) when the instance has any, so `query.compile(db.printer())` is filtered like `query.toSQL()`.

**Not covered:** raw SQL, and graph-table sources. A table reached through them is not filtered.

### queryLimit

```ts
// Auto-inject LIMIT on unbounded SELECTs
const db = sumak({
  plugins: [queryLimit({ maxRows: 1000 })],
  ...
})

db.selectFrom("users").select("id").toSQL()
// SELECT "id" FROM "users" LIMIT 1000

db.selectFrom("users").select("id").limit(5).toSQL()
// SELECT "id" FROM "users" LIMIT 5  — explicit limit preserved
```

### camelCase

```ts
// Transform snake_case result columns to camelCase
const db = sumak({
  plugins: [camelCase()],
  ...
})
```

### optimisticLock

```ts
// Auto-inject WHERE version = N and SET version = version + 1 on UPDATE
// Use a callback for per-row version:
let rowVersion = 3
const db = sumak({
  plugins: [
    optimisticLock({
      tables: ["users"],
      currentVersion: () => rowVersion,  // called per query
    }),
  ],
  ...
})

rowVersion = fetchedRow.version  // set before each update
db.update("users").set({ name: "Bob" }).where(({ id }) => id.eq(1)).toSQL()
// UPDATE "users" SET "name" = $1, "version" = ("version" + 1)
//   WHERE ("id" = $2) AND ("version" = $3)
```

### dataMasking

```ts
// Mask sensitive data in query results
const db = sumak({
  plugins: [
    dataMasking({
      rules: [
        { column: "email", mask: "email" },    // "alice@example.com" → "al***@example.com"
        { column: "phone", mask: "phone" },    // "+1234567890" → "***7890"
        { column: "name", mask: "partial" },   // "John Doe" → "Jo***"
        { column: "ssn", mask: (v) => `***-**-${String(v).slice(-4)}` },  // custom
      ],
    }),
  ],
  ...
})
```

### subjectType (CASL / authorization)

Stamp every row coming back from a mapped table with a stable
subject-type string. Authorization libraries like CASL can then match
rules against the row directly, without the caller having to wrap
results in `as(row, "Message")`.

```ts
import { sumak, pgDialect, subjectType } from "sumak"

const db = sumak({
  dialect: pgDialect(),
  driver,
  plugins: [subjectType({ tables: { messages: "Message", users: "User" } })],
  tables: { messages: { ... }, users: { ... } },
})

const msg = await db.selectFrom("messages").where(({ id }) => id.eq(1)).one()
// msg.__typename === "Message"

// CASL — rule referencing "Message" matches without a manual cast.
ability.can("update", msg)
```

Customise the field name with `field: "_subject"`. The plugin never
overwrites a field already present on the row. Fires on `.many()` /
`.one()` / `.first()` — driverless `toSQL()` flows return unchanged SQL.

### caslAuthz (CASL rules → AST WHERE injection)

Turn a CASL `Ability` into SQL. The plugin rewrites every
`SELECT` / `UPDATE` / `DELETE` on a mapped table to `AND` in the
CASL-derived predicate, wherever the table occurs (FROM, joins,
`UPDATE … FROM`, `DELETE … USING`, upserts, MERGE), the same way `@casl/prisma`'s `accessibleBy`
rewrites Prisma queries — but we inject straight into sumak's AST,
so EXPLAIN, `onQuery`, rewrite rules, and normalized statement
caches all see the filtered query.

```ts
import { AbilityBuilder, createMongoAbility } from "@casl/ability"
import { sumak, pgDialect, caslAuthz } from "sumak"

const { can, cannot, build } = new AbilityBuilder(createMongoAbility)
can("read", "Post", { authorId: currentUserId })
can("read", "Post", { published: true })
cannot("read", "Post", { status: "archived" })
can("update", "Post", { authorId: currentUserId })
const ability = build()

const db = sumak({
  dialect: pgDialect(),
  tables: {
    posts: {/* ... */},
  },
  plugins: [
    caslAuthz({
      ability,
      subjects: { posts: "Post" }, // keyof DB → CASL subject string
    }),
  ],
})

db.selectFrom("posts").select("id", "title").toSQL()
// SELECT "id", "title" FROM "posts"
// WHERE (("authorId" = $1 OR "published" = $2) AND NOT ("status" = $3))

db.update("posts")
  .set({ title: "x" })
  .where(({ id }) => id.eq(7))
  .toSQL()
// UPDATE "posts" SET "title" = $1
// WHERE ("id" = $2) AND ("authorId" = $3)
```

No CASL import is needed on the sumak side — the plugin depends on the
structural `ability.rulesFor(...)` contract (stable across `@casl/ability`
5.x and 6.x), so sumak stays CASL-peer-dep-free.

**Forbidden (no matching rule).** By default the plugin throws
`ForbiddenByCaslError` at compile time — fail-loud matches the
`@casl/prisma` default. For Postgres-RLS-style silent zero rows use
`onForbidden: "empty"`, which injects `WHERE FALSE` instead:

```ts
caslAuthz({
  ability,
  subjects: { posts: "Post" },
  onForbidden: "empty", // SELECT still runs, returns zero rows
})
```

**Custom action names.** Remap sumak verbs to your ability actions:

```ts
caslAuthz({
  ability,
  subjects: { posts: "Post" },
  actions: { select: "view", update: "edit", delete: "remove" },
})
```

**Scope (v1).**

- Fires on `SELECT`, `UPDATE`, `DELETE` (plus `RETURNING` rows), upserts and MERGE.
- A table that is only read (a join, `FROM` / `USING`, a MERGE source) uses the read action. `DO UPDATE` and MERGE branches use the update or delete action. RIGHT, FULL and CROSS joins use a derived table, as in `multiTenant`.
- Raw SQL and graph-table sources are not covered.
- **INSERT is not touched**: CASL conditions can reference columns the
  caller didn't set (server defaults, triggers), producing false
  positives and false negatives. Check inserts application-side with
  `ability.can("create", subject(...))` or use `multiTenant` for
  tenant-column injection.
- **Field-level permit/forbid** (`permittedFieldsOf` → prune SELECT
  columns / UPDATE SET keys) is not in v1 — it needs schema awareness
  the plugin layer doesn't carry today. On the roadmap.
- **Supported ucast operators:** `eq`, `ne`, `in`, `nin`, `gt`, `gte`,
  `lt`, `lte`, `and`, `or`, `not`. Rules using `regex`, `exists`,
  `elemMatch`, `all`, or `size` throw `UnsupportedCaslOperatorError`
  at compile time rather than silently skipping.

#### Without the plugin — utility path

If you'd rather opt in per-query, `caslToSumakWhere` converts the
current `Ability` into an `Expression<boolean>` you can drop straight
into `.where(...)`:

```ts
import { caslToSumakWhere } from "sumak"

const where = caslToSumakWhere({ ability, action: "read", subject: "Post" })
const rows = await db
  .selectFrom("posts")
  .where(() => where)
  .many()
```

Same converter under the hood, no plugin state, nothing to register —
useful for ad-hoc admin queries or when you want an explicit
authz-on/authz-off split.

#### Ordering with `multiTenant`

Register `caslAuthz` **before** `multiTenant`. The resulting SQL is
`WHERE casl_where AND tenant_id = ?` — authz filters rows first,
tenancy narrows further. Reversing the order still produces
semantically equivalent SQL (AND commutes), but the intuitive
layering is lost. The two plugins use independent idempotency flags
so neither blocks the other on the recursive subquery pass.

### Combining plugins

```ts
import {
  sumak, pgDialect,
  withSchema, softDelete, audit, multiTenant, queryLimit, subjectType, caslAuthz,
} from "sumak"

const db = sumak({
  dialect: pgDialect(),
  plugins: [
    withSchema("public"),
    softDelete({ tables: ["users"] }),
    audit({ tables: ["users", "posts"] }),
    caslAuthz({ ability, subjects: { users: "User", posts: "Post" } }),
    multiTenant({ tables: ["users", "posts"], tenantId: () => currentTenantId }),
    subjectType({ tables: { users: "User", posts: "Post" } }),
    queryLimit({ maxRows: 5000 }),
  ],
  tables: { ... },
})
```

> Plugins are plain factory functions (`softDelete(...)`, `audit(...)`, …) — no `new` keyword, no class imports. The previous `SoftDeletePlugin`, `AuditTimestampPlugin`, etc. classes are now internal.

---

## Hooks

```ts
// Query logging
db.hook("query:after", (ctx) => {
  console.log(`[SQL] ${ctx.query.sql}`)
})

// Modify AST before compilation
db.hook("select:before", (ctx) => {
  // Inspect or adjust the root query: tags, logging, tracing.
})

// Transform results
db.hook("result:transform", (rows) => {
  return rows.map(toCamelCase)
})

// Unregister
const off = db.hook("query:before", handler)
off()
```

Hooks fire once, for the root statement. Subqueries, CTEs and the embedded SELECT of a
`CREATE VIEW` are not passed to them, so do not use a hook for tenant isolation: use
[`multiTenant`](#multitenant), a plugin, which rewrites every level.

---

## Dialects

4 dialects supported. Same query, different SQL:

```ts
// PostgreSQL  → SELECT "id" FROM "users" WHERE ("id" = $1)
// MySQL       → SELECT `id` FROM `users` WHERE (`id` = ?)
// SQLite      → SELECT "id" FROM "users" WHERE ("id" = ?)
// MSSQL       → SELECT [id] FROM [users] WHERE ([id] = @p0)
```

```ts
import { mssqlDialect } from "sumak/mssql"
import { mysqlDialect } from "sumak/mysql"
import { pgDialect } from "sumak/pg"
import { sqliteDialect } from "sumak/sqlite"
```

### Tree Shaking

Import only the dialect you need — unused dialects are eliminated:

```ts
import { sumak } from "sumak"
import { pgDialect } from "sumak/pg"
import { serial, text } from "sumak/schema"
```

---

## Namespaces

Grouped helpers live under short namespaces instead of polluting the top-level import. Everything in a namespace tree-shakes identically to a flat export.

```ts
import { win, str, num, arr, ast, tx, over, val } from "sumak"

// Window functions
over(win.rowNumber(), (w) => w.partitionBy("dept").orderBy("salary", "DESC"))
over(win.rank(), (w) => w.orderBy("score", "DESC"))
over(win.lag(col.price, 1), (w) => w.orderBy("date"))

// String functions
str.upper(col.name)
str.concat(col.first, val(" "), col.last)
str.length(col.email)

// Math
num.abs(col.balance)
num.round(col.price, 2)
num.greatest(col.a, col.b)

// PostgreSQL array operators
arr.contains(col.tags, unsafeRawExpr("ARRAY['sql']")) // @>
arr.overlaps(col.tags, unsafeRawExpr("ARRAY['sql','ts']")) // &&

// Low-level AST (plugin authors, advanced use)
ast.binOp("=", ast.col("id"), ast.lit(1))
ast.visit(node, visitor)
```

| Namespace | What it covers                                                                                   |
| --------- | ------------------------------------------------------------------------------------------------ |
| `win`     | Window fns: `rowNumber`, `rank`, `denseRank`, `lag`, `lead`, `ntile`, `over`, `filter`           |
| `str`     | String fns: `upper`, `lower`, `concat`, `substring`, `trim`, `length`                            |
| `num`     | Math fns: `abs`, `round`, `ceil`, `floor`, `greatest`, `least`                                   |
| `arr`     | Array ops (PG): `contains`, `containedBy`, `overlaps`                                            |
| `tx`      | Transactions: `begin`, `commit`, `rollback`, `savepoint`, …                                      |
| `ast`     | Node factories & traversal: `col`, `lit`, `binOp`, `visit`, `Transformer`, `select`, `insert`, … |

---

## Transactions

### `db.transaction()` — scoped execution (needs a driver)

When a `Driver` is configured (see [Executing Queries](#executing-queries-driver)),
wrap a block of work in a real transaction. Commits on resolve, rolls back on throw:

```ts
const user = await db.transaction(async (tx) => {
  const u = await tx.insertInto("users").values({ name: "Alice" }).returningAll().one()
  await tx.insertInto("audit_log").values({ userId: u.id, action: "signup" }).exec()
  return u
})
```

Pass isolation / read-only / dialect-specific options as the second argument:

```ts
await db.transaction(
  async (tx) => {
    /* ... */
  },
  {
    isolation: "SERIALIZABLE",
    readOnly: true,
  },
)
```

If your `Driver` implements `transaction(fn)`, sumak delegates to it — the driver
owns connection pinning. Otherwise sumak emits `BEGIN` / `COMMIT` / `ROLLBACK`
via `driver.execute`, which is safe for drivers with sticky connections.

### Lower-level TCL builders

Generate dialect-aware TCL SQL — `BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT`, and isolation levels. Same philosophy as DDL: sumak builds the SQL, your driver executes it.

```ts
import { sumak, pgDialect, tx } from "sumak"

const db = sumak({ dialect: pgDialect(), tables: { ... } })

db.compile(tx.begin())
// { sql: "BEGIN", params: [] }

db.compile(tx.begin({ isolation: "SERIALIZABLE", readOnly: true }))
// { sql: "BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY", params: [] }

db.compile(tx.begin({ isolation: "SERIALIZABLE", readOnly: true, deferrable: true }))
// { sql: "BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY DEFERRABLE", params: [] }

db.compile(tx.commit())                    // COMMIT
db.compile(tx.rollback())                  // ROLLBACK
db.compile(tx.commit({ chain: true }))     // COMMIT AND CHAIN

db.compile(tx.savepoint("sp1"))            // SAVEPOINT "sp1"
db.compile(tx.releaseSavepoint("sp1"))     // RELEASE SAVEPOINT "sp1"
db.compile(tx.rollbackTo("sp1"))           // ROLLBACK TO SAVEPOINT "sp1"

// MySQL/MSSQL-style explicit SET TRANSACTION
db.compile(tx.setTransaction({ isolation: "READ COMMITTED" }))
// SET TRANSACTION ISOLATION LEVEL READ COMMITTED
```

### Dialect-specific options

```ts
// MySQL: START TRANSACTION WITH CONSISTENT SNAPSHOT
tx.begin({ consistentSnapshot: true, readOnly: true })
// START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY

// SQLite: BEGIN DEFERRED / IMMEDIATE / EXCLUSIVE
tx.begin({ locking: "IMMEDIATE" })
// BEGIN IMMEDIATE

// MSSQL: SNAPSHOT isolation
tx.setTransaction({ isolation: "SNAPSHOT" })
// SET TRANSACTION ISOLATION LEVEL SNAPSHOT
```

### Dialect differences

|                   | PostgreSQL            | MySQL                       | SQLite                                   | MSSQL                |
| ----------------- | --------------------- | --------------------------- | ---------------------------------------- | -------------------- |
| Begin             | `BEGIN`               | `START TRANSACTION`         | `BEGIN`                                  | `BEGIN TRANSACTION`  |
| Isolation level   | Inline in BEGIN       | `SET TRANSACTION`           | Not supported                            | `SET TRANSACTION`    |
| Access mode       | Inline in BEGIN       | Inline in START TRANSACTION | Not supported                            | Not supported        |
| SQLite locking    | -                     | -                           | `BEGIN DEFERRED / IMMEDIATE / EXCLUSIVE` | -                    |
| Savepoint         | `SAVEPOINT x`         | `SAVEPOINT x`               | `SAVEPOINT x`                            | `SAVE TRANSACTION x` |
| Release savepoint | `RELEASE SAVEPOINT x` | `RELEASE SAVEPOINT x`       | `RELEASE SAVEPOINT x`                    | Not supported        |
| Commit            | `COMMIT`              | `COMMIT`                    | `COMMIT`                                 | `COMMIT TRANSACTION` |

---

## Executing Queries (Driver)

By default, sumak just builds SQL — you execute it. Pass a `Driver` to
`sumak({ …, driver })` and every builder gets async execute methods:

```ts
import { sumak, pgDialect, type Driver } from "sumak"
import { Pool } from "pg"

// 10-line adapter — user-provided so sumak has zero runtime deps.
const pool = new Pool({ connectionString: process.env.DATABASE_URL })
const driver: Driver = {
  async query(sql, params) {
    const r = await pool.query(sql, [...params])
    return r.rows
  },
  async execute(sql, params) {
    const r = await pool.query(sql, [...params])
    return { affected: r.rowCount ?? 0 }
  },
}

const db = sumak({ dialect: pgDialect(), driver, tables: { ... } })
```

### Execute methods

```ts
// SELECT
const users = await db.selectFrom("users").many() // Row[]
const user = await db
  .selectFrom("users")
  .where(({ id }) => id.eq(1))
  .one() // Row (throws on ≠1)
const found = await db
  .selectFrom("users")
  .where(({ id }) => id.eq(1))
  .first() // Row | null

// INSERT / UPDATE / DELETE without RETURNING
const r = await db.insertInto("users").values({ name: "Alice" }).exec() // { affected }

// INSERT / UPDATE / DELETE with RETURNING
const rows = await db.insertInto("users").values({ name: "Alice" }).returningAll().many()
const row = await db
  .update("users")
  .set({ active: false })
  .where(({ id }) => id.eq(1))
  .returningAll()
  .one()
```

Without a driver, `.many()` / `.one()` / `.first()` / `.exec()` throw
`MissingDriverError`; `.toSQL()` still works.

### Error model

- `MissingDriverError` — a builder was asked to execute but no driver is configured.
- `UnexpectedRowCountError` — `.one()` saw 0 or >1 rows.
- `SecurityError` — base class of the errors below.
- `RowScopeError` — `multiTenant` or `caslAuthz` could not scope a listed table, or a statement writes another tenant's id. Fields: `plugin`, `table`, `reason`. See [`multiTenant`](#multitenant).
- `CrossTenantJoinError` — `multiTenant({ strict: true })` saw a listed and an unlisted table in one SELECT.
- `ForbiddenByCaslError` — no CASL rule allows the action. See [`caslAuthz`](#caslauthz-casl-rules--ast-where-injection).

Driver errors (connection loss, constraint violations, etc.) surface unchanged
so retry/observability wrappers keep working.

---

## Migrations

Sumak ships a structural schema-diff engine: feed it two `tables` shapes, get
back the DDL steps to go from one to the other.

```ts
import { sumak, pgDialect, serial, text, diffSchemas, applyMigration } from "sumak"

const before = {
  users: { id: serial().primaryKey(), name: text().notNull() },
}
const after = {
  users: { id: serial().primaryKey(), name: text().notNull(), email: text() },
  posts: { id: serial().primaryKey(), title: text().notNull() },
}

// Pure — no driver needed. Returns DDLNode[].
const nodes = diffSchemas(before, after)
```

### Plan + apply

```ts
// Returns the plan (compiled SQL per step) without touching the database.
const plan = planMigration(db, before, after)
console.log(plan.steps.map((s) => s.sql))
console.log("destructive:", plan.hasDestructiveSteps)

// Plan + execute in a single transaction (rolls back on any failure).
const { applied, statements } = await applyMigration(db, before, after)
```

### Column defaults

A default that is added or changed on an existing column becomes a
`SET DEFAULT` step. A removed default becomes `DROP DEFAULT`. Literal defaults
and ``defaultTo(sql`…`)`` expressions are compared by value, so an unchanged
default emits nothing.

### Destructive-change guard

Drops are opt-in — the diff throws `DestructiveMigrationError` unless you ask for them:

```ts
diffSchemas(before, after, { allowDestructive: true }) // OK, emits DROPs
diffSchemas(before, after, { allowDestructive: "ignore" }) // skip DROPs, keep adds
```

Dropping a constraint that has no `name` in the "before" schema throws, because
`DROP CONSTRAINT` needs a name. Give the constraint a `name`, or pass
`allowDestructive: "ignore"` to skip that drop.

### Ordering

The diff output is safe to run as a single transaction on PG: drops →
new-table creates (topologically sorted by FK dependencies) → ADD COLUMN
/ ALTER COLUMN on survivors.

---

## Schema as code

`defineSchema` holds everything the database has, not only tables, so one value
describes it and the migration diff compares two of them
([#91](https://github.com/productdevbook/sumak/issues/91)).

```ts
import {
  ast,
  applyMigration,
  createFunction,
  createPolicy,
  createTrigger,
  defineSchema,
  integer,
  namedEnum,
  pgDialect,
  serial,
  sumak,
  text,
  triggerScope,
} from "sumak"

const role = namedEnum("user_role", ["admin", "member"])

const tables = {
  users: { id: serial().primaryKey(), name: text().notNull(), role: role.column().notNull() },
  orders: { id: serial().primaryKey(), owner: text().notNull(), price: integer().notNull() },
}
const probe = sumak({ dialect: pgDialect(), tables })

const row = triggerScope<{ price: number }>(["price"])
const guardPrice = createFunction("guard_price")
  .returns("trigger")
  .plpgsql((b) => {
    b.if(ast.lte(row.new.price.node, ast.lit(0)), (t) =>
      t.raise("exception", "price must be positive"),
    )
    b.return(ast.col("new"))
  })
  .buildNode()

const schema = defineSchema({
  tables,
  enums: [role],
  views: {
    member_names: probe.schema
      .createView("member_names")
      .asSelect(probe.selectFrom("users").select("id", "name").build())
      .build(),
  },
  functions: [guardPrice],
  triggers: [
    createTrigger("orders_guard")
      .on("orders")
      .before("INSERT")
      .forEachRow()
      .executeFunction("guard_price")
      .build(),
  ],
  rls: { orders: "enable" },
  policies: [
    createPolicy("orders_owner")
      .on("orders")
      .for("SELECT")
      .using(ast.eq(ast.col("owner"), ast.fn("current_setting", [ast.lit("app.user")])))
      .build(),
  ],
})

const db = sumak({ dialect: pgDialect(), driver, schema }) // typed like `tables`
await applyMigration(db, {}, schema) // from nothing to `schema`
```

`diffSchemas`, `planMigration` and `applyMigration` take a `Schema` or a plain
`tables` record on either side. Later changes are the same call with the old
and the new schema.

### Keys

| Key         | Value                                                            |
| ----------- | ---------------------------------------------------------------- |
| `tables`    | Same as `sumak({ tables })`. Required.                           |
| `enums`     | `namedEnum(...)[]`, or `{ name: ["a", "b"] }`.                   |
| `views`     | `{ name: db.schema.createView(name).asSelect(select).build() }`. |
| `functions` | `createFunction(...).build()` or `.buildNode()` results.         |
| `triggers`  | `createTrigger(...).on(table).executeFunction(name).build()`.    |
| `rls`       | `{ table: "enable" \| "force" }`.                                |
| `policies`  | `createPolicy(name).on(table)...build()` results.                |

`namedEnum(name, values).column()` is typed as the union of its values on select
and insert. The name is an identifier or `schema.identifier`. A column from an
enum that `enums` does not list throws.

`defineSchema` throws for: an enum listed twice or with duplicate values; a view
key that differs from its node name, or a view without a SELECT; a duplicate
function (same schema, name and input argument types — overloads differ), trigger
(table and name) or policy (table and name); an `rls` table not in `tables`; a
policy on a table without an `rls` entry (it would have no effect).

### What a diff does

- **Enums.** New values become `ALTER TYPE … ADD VALUE`, in position. Removing or
  reordering a value throws `EnumMigrationError`: PostgreSQL cannot do it without
  rebuilding the type. A removed enum is dropped, and refused while a column of the
  target schema still uses it.
- **Views.** A changed view is `DROP` + `CREATE`, with the views that read it
  rebuilt too.
- **Functions.** A body, volatility, language, `strict`, security or parallel
  change is `CREATE OR REPLACE`. A changed return type, or argument name, mode or
  default, is `DROP` + `CREATE`; a removal is `DROP`. Everything that calls a
  dropped function (views, functions, policies) is dropped and recreated with it,
  and so are the triggers that execute it. Removing a function the target schema
  still calls throws.
- **Triggers.** A changed trigger is `DROP` + `CREATE`.
- **RLS.** `enable`, `force`, back to `enable` (`NO FORCE`), or removed
  (`DISABLE`, after `NO FORCE` when it was forced).
- **Policies.** A changed role list, `USING` or `WITH CHECK` is `ALTER POLICY`.
  A changed command, permissive or restrictive kind, or a removed role list,
  `USING` or `WITH CHECK` is `DROP` + `CREATE`.

Order, so one transaction works. Drops: policies, RLS, triggers, views,
functions, then tables and columns. Creates: enums, tables, functions, views,
triggers, RLS, policies. Functions and views are each ordered by what they call
or read.

### Raw SQL entries

Definitions read from a catalog are text, not builder calls. Two builders take
that text:

```ts
import { createFunction, CreateViewBuilder, sql } from "sumak"

const view = new CreateViewBuilder("member_names").asSql(sql`SELECT id, name FROM users`).build()

const fn = createFunction("one").returns("integer").languageSql().rawBody("SELECT 1").buildNode()
```

The view's `.asSql()` takes a `sql` template and prints the query as written.
`createFunction(…).rawBody(text)` prints the body verbatim between dollar quotes (the
tag is chosen so the body cannot close it); set the language first. For new code use
`.asSelect()`, `.body()` or `.plpgsql()`. A dependency that exists only inside raw text
is not ordered by the diff.

### What `allowDestructive` gates

Only data loss: `DROP TABLE`, `DROP COLUMN` and `DROP TYPE` throw
`DestructiveMigrationError` unless `allowDestructive` is set, and are the steps
`plan.hasDestructiveSteps` counts. Removing a view, function, trigger, policy or
RLS entry is not gated. `allowDestructive: "ignore"` keeps all removed objects;
changed ones are still rebuilt.

Limits: function calls are matched by name, so overloads and schema-qualified
calls are not told apart; a function body that reads a view created in the same
plan is created too early.

### Other dialects

Enums, functions, triggers, RLS and policies are PostgreSQL only. On MySQL, MSSQL
and SQLite a schema that uses them throws `UnsupportedDialectFeatureError` when
the plan compiles. Tables and views work everywhere.

---

## Introspection

Read a live database's schema and generate matching sumak TypeScript code.

```ts
import { writeFileSync } from "node:fs"

import { sumak, pgDialect, introspect, generateSchemaCode } from "sumak"

const db = sumak({ dialect: pgDialect(), driver, tables: {} })
const schema = await introspect(db.driver(), "pg") // IntrospectedSchema

// Emit a file you can commit next to your app:
writeFileSync("schema.ts", generateSchemaCode(schema))
```

Per-dialect entry points: `introspectPg`, `introspectMysql`,
`introspectSqlite`, `introspectMssql`. They all normalise to the same
`IntrospectedSchema` shape, so the generator and migration diff don't
care which engine produced it.

### What's recovered

- Table + column names.
- Data types (mapped back to sumak column factories).
- `notNull` / `nullable`, single- and multi-column `primaryKey`,
  `unique`, foreign keys (including composite) with `ON DELETE` /
  `ON UPDATE` actions.
- CHECK constraint bodies — parsed from `pg_get_constraintdef` on
  PG, `information_schema.check_constraints` on MySQL ≥ 8.0.16,
  `sys.check_constraints` on MSSQL, and `sqlite_master.sql` on
  SQLite.
- Named indexes — non-PK / non-UNIQUE indexes round-trip with their
  column order, `UNIQUE` flag, `USING` method (PG / MySQL), and
  partial `WHERE` predicate preserved.
- SERIAL / AUTOINCREMENT / IDENTITY detection (via each dialect's
  tell: `nextval(…)` default on PG, `auto_increment` on MySQL,
  `is_identity` on MSSQL, pragma info on SQLite).

### What `generateSchemaCode` emits

- `DEFAULT` literals (number, string, boolean, `NULL`) become
  `.defaultTo(<literal>)`. PG `'x'::text` casts are accepted.
- The `now()` / `CURRENT_TIMESTAMP` / `CURRENT_DATE` / `CURRENT_TIME` family and
  `gen_random_uuid()` (PG), `getdate()` / `newid()` and friends (MSSQL) become
  ``.defaultTo(sql`…`)``. The output then starts with `import { sql } from "sumak"`
  next to the schema import.
- `serial` / `bigserial` defaults are implied by the column factory.
- A composite primary key or any CHECK constraint makes the table print as
  `defineTable(name, columns, { constraints })`, with `primaryKey` and `checks`.
  Check bodies are the raw SQL the catalog reports.

### Enums, views, functions, triggers, RLS and policies (PostgreSQL)

`introspectPg` also returns `enums`, `views`, `functions`, `triggers`, `rls` and
`policies` (objects owned by an extension are skipped, views come in dependency
order). When any exist, `generateSchemaCode` emits a `defineSchema({ … })` module
instead of a `tables` object, and enum columns become `<enum>.column()`. Tables-only
output is unchanged. View queries, function bodies, trigger `WHEN` and policy
`USING` / `WITH CHECK` are the SQL text the catalog reports, written with
`.asSql()`, `.rawBody()` and `sql` templates; plpgsql is not turned back into the typed builder.

Not recovered: materialized views and view options, languages other than `sql` and
`plpgsql`, procedures, aggregates, `RETURNS TABLE`, function `SET` / cost / leakproof,
trigger enabled state, constraint triggers, enums outside the schema, roles and
grants. A policy on a table without RLS is emitted as a TODO comment.

### What's not yet recovered

- Any other `DEFAULT` expression. The raw SQL is kept in `defaultExpression`,
  but `generateSchemaCode` leaves the default out and writes a
  `// TODO: DEFAULT <expr>` comment after the column.

---

## CLI

A zero-dep `sumak` command migrates a live database, generates migration SQL and
introspects. Drop a `sumak.config.ts` at the repo root:

```ts
// sumak.config.ts
import { Pool } from "pg"
import { defineConfig } from "sumak/cli"
import { pgDriver } from "sumak/drivers/pg"

import { schema } from "./src/schema.ts" // defineSchema({ ... })

export default defineConfig({
  dialect: "pg",
  driver: () => pgDriver(new Pool({ connectionString: process.env.DATABASE_URL })),
  schema: () => schema,
})
```

`schema()` may return a `defineSchema()` value, a `{ tables }` object, or a
`sumak()` instance (built with `schema` it keeps its enums, views and the rest).
`namespace` picks the PostgreSQL schema (default `public`); `migrate` and
`generate` read and write only that schema.

```bash
sumak migrate plan           # print the DDL that would run; changes nothing
sumak migrate up             # apply it
sumak generate --out ./migrations/001_init.sql   # write the same DDL to a file
sumak introspect             # read the database, print a TypeScript schema
sumak introspect --out src/schema.generated.ts
```

`migrate` and `generate` read the live database and diff it against `schema()`,
so `migrate plan` right after `migrate up` prints `-- no changes`. `migrate up`
reads it inside the migration lock. This works on all four dialects. On MySQL the
driver needs `transaction()`, because the read has to stay on one connection.

**What is managed.** Tables and columns always. Enums, views, functions, triggers,
`rls` and `policies` only when `schema()` is a `defineSchema` that has that key:
a key that is absent leaves the live objects of that kind untouched, an empty one
(`views: {}`) drops them all. A `{ tables }` schema never touches views.

**`--allow-destructive`.** A live object the schema does not contain (table,
column, view, function, trigger, policy, enum, RLS setting) is dropped by the diff.
Without the flag `up` and `generate` change nothing, list what would be dropped,
and exit with an error. `plan` always prints the full plan and warns on stderr.

**Warnings.** Printed to stderr as `warning: …`. They name what cannot be compared
with the live database:

- table and column comments, and materialized view definitions, are set only when
  created;
- a column-level `.unique()`, `.references()` or `.check()` missing on an existing
  column is reported, not added; declare it in the table constraints to migrate it;
- on SQLite, constraints, defaults and column types of an existing table cannot be
  altered;
- MySQL 8 ignores a column-level `.references()`: no foreign key is created. Declare it
  in the table's `foreignKeys` constraints, with the referencing column typed
  `bigint unsigned` when it points at a `serial()`;
- on MySQL, an existing view is not compared with the schema, so a changed view
  definition is not migrated.

Views, policies, checks and defaults are compared as the database prints them. On
PostgreSQL the schema is created in a scratch schema inside a transaction that is
always rolled back; SQLite and SQL Server do the same with prefixed scratch tables,
and MySQL uses temporary tables.

Flags: `--config <path>`, `--out <path>`, `--print`, `--allow-destructive`,
`--no-transaction`, `--no-lock` (skip advisory lock). The argv parser is ~40 lines
of TypeScript — no `commander` / `yargs` / `tsx` runtime deps.

`sumak introspect` writes a `defineSchema` module on PostgreSQL when the database
has enums, views, functions, triggers, RLS or policies (see
[Introspection](#introspection)); otherwise the `tables` object.

### Reading the live schema from code

```ts
import { diffSchemas, readLiveSchema } from "sumak"

const live = await readLiveSchema(db, schema, { namespace: "public" }) // db has a driver
console.log(live.warnings, live.removals)
const nodes = diffSchemas(live.before, schema, { allowDestructive: true })
```

`live.before` is the `before` side of the diff, `live.removals` lists the live
objects the diff would drop, `live.warnings` is the list above.

---

## Benchmarks

`bench/compile.bench.ts` pits sumak's query compiler against
**kysely 0.29.5** and **drizzle-orm 1.0.0-rc.4** on 48 shapes.
sumak wins 32 of them; it is faster than drizzle on all 48, by
2.2×–14.7×, and trades with kysely — up to 2.5× ahead, up to
1.9× behind on WHERE chains and scalar functions. Full numbers,
the list of what it loses and why, and per-compile wall time in
[`bench/README.md`](./bench/README.md).

Run locally:

```bash
bunx vitest bench --run bench/compile.bench.ts
```

A regression guard (`PERF_GUARD=1 bunx vitest run bench/regression.test.ts`)
holds a loose floor per scenario so accidental 2× slowdowns show
up in CI; see [`bench/baseline.json`](./bench/baseline.json).

Prisma is intentionally excluded — it's a code-gen + engine layer,
not a pure query builder, so a compile-time comparison would be a
category error.

---

## Examples

Six runnable integration recipes in [`examples/`](./examples). All
target **Node 24+**. Each directory has a `sumak.config.ts` wired
to the CLI (`bun run migrate`) and a README calling out the
runtime-specific gotchas.

| directory                              | stack                      |
| -------------------------------------- | -------------------------- |
| [`express/`](./examples/express)       | Express 5 + pg             |
| [`fastify/`](./examples/fastify)       | Fastify 5 + pg             |
| [`aws-lambda/`](./examples/aws-lambda) | AWS Lambda + pg            |
| [`nextjs/`](./examples/nextjs)         | Next.js 16 App Router + pg |
| [`nuxt/`](./examples/nuxt)             | Nuxt 4 + Nitro + pg        |
| [`nitro/`](./examples/nitro)           | Nitro 3 standalone + pg    |

Highlights: per-request tenant scopes via `multiTenant({ strict: true })`,
streaming NDJSON responses backed by pg cursors, `AbortSignal`
propagation from client disconnects down to driver cancellation,
HMR-safe `Pool` reuse via Nitro's `close` hook, and Lambda timeout
handling via `getRemainingTimeInMillis()`.

---

## Architecture

sumak uses a 7-layer pipeline. Your code never touches SQL strings — everything flows through an AST.

```
┌─────────────────────────────────────────────────────────────────┐
│  1. SCHEMA                                                      │
│     sumak({ dialect, tables: { users: { id: serial(), ... } } })│
│     → DB type auto-inferred, zero codegen                       │
├─────────────────────────────────────────────────────────────────┤
│  2. BUILDER                                                     │
│     db.selectFrom("users").select("id").where(...)              │
│     → Immutable, chainable, fully type-checked                  │
├─────────────────────────────────────────────────────────────────┤
│  3. AST                                                         │
│     .build() → SelectNode (frozen, discriminated union)         │
│     → ~40 node types, Object.freeze on all outputs              │
├─────────────────────────────────────────────────────────────────┤
│  4. PLUGIN / HOOK                                               │
│     Plugin.transformNode() → Hook "query:before"                │
│     → AST rewriting, multi-tenancy, soft delete, logging        │
├─────────────────────────────────────────────────────────────────┤
│  5. NORMALIZE (NbE)                                             │
│     Predicate simplification, constant folding, deduplication   │
│     → Canonical form via Normalization by Evaluation            │
├─────────────────────────────────────────────────────────────────┤
│  6. OPTIMIZE (Rewrite Rules)                                    │
│     Predicate pushdown, subquery flattening, user rules         │
│     → Declarative rules applied to fixpoint                     │
├─────────────────────────────────────────────────────────────────┤
│  7. PRINTER                                                     │
│     .toSQL() → { sql: "SELECT ...", params: [...] }             │
│     → Dialect-specific: PG ($1), MySQL (?), MSSQL (@p0)        │
└─────────────────────────────────────────────────────────────────┘
```

### Why AST-first?

The query is never a string until the very last step. This means:

- **Plugins can rewrite queries** — add WHERE clauses, prefix schemas, transform joins
- **Hooks can inspect/modify** — logging, tracing (root statement only)
- **Normalize simplifies** — duplicate predicates, tautologies, constant expressions
- **Optimize rewrites** — predicate pushdown, subquery flattening, custom rules
- **Printers are swappable** — same AST, different SQL per dialect
- **No SQL injection** — values are always parameterized

### Key design decisions

- **Params at print time** — no global state, no index tracking during build
- **Immutable builders** — every method returns a new instance
- **Proxy-based column access** — `({ age }) => age.gt(18)` with full type safety
- **Phantom types** — `Expression<T>` carries type info with zero runtime cost
- **NbE normalization** — expressions reduced to canonical form before printing
- **Compiled queries** — pre-bake SQL at setup, zero AST walk at runtime

---

## Acknowledgments

sumak wouldn't exist without the incredible work of these projects:

- **[Kysely](https://github.com/kysely-org/kysely)** — Pioneered the AST-first approach for TypeScript query builders. The `DB/TB/O` generic threading pattern, immutable builder design, and visitor-based printer architecture are directly inspired by Kysely.
- **[Drizzle ORM](https://github.com/drizzle-team/drizzle-orm)** — Proved that schema-as-code (no codegen) is the right developer experience. The `defineTable()` + column builder pattern in sumak follows Drizzle's lead.
- **[JOOQ](https://github.com/jOOQ/jOOQ)** — The original AST-first SQL builder (Java). Showed that a clean AST layer makes multi-dialect support elegant.
- **[SQLAlchemy](https://github.com/sqlalchemy/sqlalchemy)** — Demonstrated that separating the expression layer from the ORM layer gives maximum flexibility.

---

## License

[MIT](./LICENSE)
