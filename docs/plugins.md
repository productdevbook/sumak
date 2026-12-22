# Plugins

<!-- docs:use getting-started#instances -->

The examples use the schema and `db` of [Getting started](./getting-started.md#quick-start).

Plugins are plain factory functions — no `new`, no class imports. They rewrite the AST of every statement, so a plugin cannot be skipped: there is no way to print a query without them. A plugin option that names a table or column the schema does not have throws when the instance is created (and in `db.use()`):

```text
Plugin "soft-delete" names the table "user", which is not in the schema. Tables: [users, posts, ...].
```

Plugins run on the statement after the before-hooks and your rewrite rules, in the order you list them. Normalization, the check that every UPDATE and DELETE has a WHERE, and the printer come after them. A hook therefore never sees the predicate a plugin adds, and cannot take it off.

The examples here and in [Row scoping by tenant](./multi-tenant.md) and [CASL](./casl.md) use this schema; the plugin default column names (`deleted_at`, `tenant_id`, `created_at`, `updated_at`, `version`) are the ones it has.

<!-- docs:prelude plugins -->

```ts
import { boolean, defineSchema, integer, serial, text, timestamp } from "sumak"

const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      email: text(),
      tenant_id: integer().notNull(),
      version: integer().notNull().defaultTo(1),
      deleted_at: timestamp(),
      created_at: timestamp(),
      updated_at: timestamp(),
    },
    posts: {
      id: serial().primaryKey(),
      title: text().notNull(),
      tenant_id: integer().notNull(),
      authorId: integer().notNull(),
      published: boolean().notNull().defaultTo(false),
      status: text().notNull().defaultTo("draft"),
    },
    orders: {
      id: serial().primaryKey(),
      currency: text().notNull(),
      tenant_id: integer().notNull(),
    },
    currency_rates: {
      code: text().primaryKey(),
      rate: integer().notNull(),
    },
  },
})
```

## withSchema

Prefixes every table that has no schema of its own. A dotted name (`"audit.logs"`) is left alone.

```ts
import { sumak, withSchema } from "sumak"
import { pgDialect } from "sumak/pg"

const db = sumak({ dialect: pgDialect(), schema, plugins: [withSchema("public")] })

db.selectFrom("users").select("id").toSQL()
// SELECT "id" FROM "public"."users"
```

`db.withSchema("tenant_42")` returns a new instance with the same plugins plus that prefix.

## softDelete

The plugin filters a listed table in every position it is read in: FROM, every join (INNER and LEFT in `ON`; RIGHT, FULL and CROSS as a derived table), `UPDATE` and its `FROM`, `DELETE … USING` and its joins, and a MERGE's source and target. **A DELETE of the table itself is left untouched**: calling `db.deleteFrom()` still performs a hard DELETE. For soft delete writes, use the explicit `db.softDelete(table)` / `db.restore(table)` builders below.

```ts
import { sumak, softDelete } from "sumak"
import { pgDialect } from "sumak/pg"

const db = sumak({ dialect: pgDialect(), schema, plugins: [softDelete({ tables: ["users"] })] })

db.selectFrom("users").select("id").toSQL()
// SELECT "id" FROM "users" WHERE ("deleted_at" IS NULL)

db.update("users")
  .set({ name: "Bob" })
  .where(({ users }) => users.id.eq(1))
  .toSQL()
// UPDATE "users" SET "name" = $1 WHERE (("id" = $2) AND ("deleted_at" IS NULL))
// params: ["Bob",1]

// A deleted user does not come back through a join
db.selectFrom("posts")
  .leftJoin("users", ({ posts, users }) => users.id.eq(posts.authorId))
  .select("title")
  .toSQL()
// SELECT "title" FROM "posts" LEFT JOIN "users" ON (("users"."id" = "posts"."authorId") AND ("users"."deleted_at" IS NULL))

// Hard delete still works — no silent rewrite:
db.deleteFrom("users")
  .where(({ users }) => users.id.eq(1))
  .toSQL()
// DELETE FROM "users" WHERE ("id" = $1)
// params: [1]
```

### Explicit soft delete / restore

```ts
import { sumak, softDelete } from "sumak"
import { pgDialect } from "sumak/pg"

const db = sumak({ dialect: pgDialect(), schema, plugins: [softDelete({ tables: ["users"] })] })

// Soft delete — race-safe (AND deleted_at IS NULL prevents double-toggle):
db.softDelete("users")
  .where(({ users }) => users.id.eq(1))
  .toSQL()
// UPDATE "users" SET "deleted_at" = CURRENT_TIMESTAMP WHERE (("id" = $1) AND ("deleted_at" IS NULL))
// params: [1]

// Restore — only affects currently-deleted rows:
db.restore("users")
  .where(({ users }) => users.id.eq(1))
  .toSQL()
// UPDATE "users" SET "deleted_at" = NULL WHERE (("id" = $1) AND ("deleted_at" IS NOT NULL))
// params: [1]

// Like any UPDATE, they need a WHERE or .allRows()
db.softDelete("users").allRows().toSQL()
// UPDATE "users" SET "deleted_at" = CURRENT_TIMESTAMP WHERE ("deleted_at" IS NULL)
```

### Bypass with `.includeDeleted()` / `.onlyDeleted()`

```ts
import { sumak, softDelete } from "sumak"
import { pgDialect } from "sumak/pg"

const db = sumak({ dialect: pgDialect(), schema, plugins: [softDelete({ tables: ["users"] })] })

db.selectFrom("users").select("id").includeDeleted().toSQL()
// SELECT "id" FROM "users"

db.selectFrom("users").select("id").onlyDeleted().toSQL()
// SELECT "id" FROM "users" WHERE ("deleted_at" IS NOT NULL)

// Admin operations: target deleted rows too
db.update("users")
  .set({ name: "x" })
  .where(({ users }) => users.id.eq(1))
  .includeDeleted()
  .toSQL()
// UPDATE "users" SET "name" = $1 WHERE ("id" = $2)
// params: ["x",1]
```

`.includeDeleted()` leaves the whole statement unfiltered, joins included. `.onlyDeleted()` shows the deleted rows of the statement's own table; its joins still read live rows. A subquery built separately keeps its own mode.

### Column name and boolean flag

```ts
import { softDelete } from "sumak"

// Custom column:
softDelete({ tables: ["users"], column: "removed_at" })

// Boolean flag — WHERE deleted = FALSE / SET deleted = TRUE
// Faster to index on some databases; Hibernate 6.4-style.
softDelete({ tables: ["users"], flag: "boolean", column: "deleted" })
```

### Caveats

- ⚠ **Soft delete does not cascade.** If a user has posts, soft-deleting the user leaves posts visible. Handle cascades at the application layer or via DB triggers.
- ⚠ **Unique constraint + soft delete**: `UNIQUE(email)` will break if you soft-delete then re-insert the same email. Use a partial unique index (sumak cannot generate it):
  ```sql
  CREATE UNIQUE INDEX users_email_active ON users(email) WHERE deleted_at IS NULL;
  ```
- `db.softDelete()` / `db.restore()` also run: with a driver they have `exec()`, `many()`, `one()` and `first()` (use `.returningAll()` for rows).
- `softDelete` / `restore` require the plugin to be registered for the table — they throw an explicit error otherwise.
- The predicate is qualified (`"users"."deleted_at"`) when several tables are in scope.
- A deleted row reached through a LEFT JOIN reads as NULLs: the filter is in `ON`.
- **Not covered:** raw SQL and graph-table sources. `softDelete` is not a security boundary; use `multiTenant` or `caslAuthz` for that.

## audit

Fills `created_at` and `updated_at` (options `createdAt`, `updatedAt`, and `createdBy`, `updatedBy` with `userId`).

```ts
import { sumak, audit } from "sumak"
import { pgDialect } from "sumak/pg"

const db = sumak({ dialect: pgDialect(), schema, plugins: [audit({ tables: ["users"] })] })

db.insertInto("users").values({ name: "Alice", tenant_id: 1 }).toSQL()
// INSERT INTO "users" ("name", "tenant_id", "created_at", "updated_at") VALUES ($1, $2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
// params: ["Alice",1]

db.update("users")
  .set({ name: "Bob" })
  .where(({ users }) => users.id.eq(1))
  .toSQL()
// UPDATE "users" SET "name" = $1, "updated_at" = CURRENT_TIMESTAMP WHERE ("id" = $2)
// params: ["Bob",1]
```

## queryLimit

```ts
import { sumak, queryLimit } from "sumak"
import { pgDialect } from "sumak/pg"

const db = sumak({ dialect: pgDialect(), schema, plugins: [queryLimit({ maxRows: 1000 })] })

db.selectFrom("users").select("id").toSQL()
// SELECT "id" FROM "users" LIMIT $1
// params: [1000]

// An explicit limit is kept
db.selectFrom("users").select("id").limit(5).toSQL()
// SELECT "id" FROM "users" LIMIT $1
// params: [5]
```

The limit goes on the statement itself. A subquery, a derived table, a CTE, an operand of a set operation, nested rows, the SELECT of an INSERT and the query of a view keep every row; write `.limit()` there when they need one.

## optimisticLock

Adds `WHERE version = N` and `SET version = version + 1` to every UPDATE on the listed tables. `currentVersion` is a value or a function called for every query.

```ts
import { sumak, optimisticLock } from "sumak"
import { pgDialect } from "sumak/pg"

let rowVersion = 3

const db = sumak({
  dialect: pgDialect(),
  schema,
  plugins: [optimisticLock({ tables: ["users"], currentVersion: () => rowVersion })],
})

// rowVersion = fetchedRow.version, before each update
db.update("users")
  .set({ name: "Bob" })
  .where(({ users }) => users.id.eq(1))
  .toSQL()
// UPDATE "users" SET "name" = $1, "version" = ("version" + 1) WHERE (("id" = $2) AND ("version" = $3))
// params: ["Bob",1,3]
```

## dataMasking

Masks sensitive columns in query results.

```ts
import { sumak, dataMasking } from "sumak"
import { pgDialect } from "sumak/pg"

const db = sumak({
  dialect: pgDialect(),
  schema,
  plugins: [
    dataMasking({
      rules: [
        { column: "email", mask: "email" }, // "alice@example.com" → "al***@example.com"
        { column: "name", mask: "partial" }, // "John Doe" → "Jo***"
        { column: "email", mask: (v) => `***-${String(v).slice(-4)}` }, // custom
      ],
    }),
  ],
})
```

Built-in masks: `"email"`, `"phone"` (`"+1234567890"` → `"***7890"`), `"partial"`.

`dataMasking` masks by the column a value comes from, not only by the output name: an aliased column, a join, a derived table, a CTE, `select *` and `returning` all resolve to their schema column, so `select({ contact: users.email })` is masked like `email`. The split for an expression:

- the output is the column's value (`min`, `max`, `coalesce`, `nullif`, a `case` result, `cast` or `scalar()` of the column): masked with the column's rule;
- `count()`, `sum()`, `avg()`, comparisons, `IN`, `BETWEEN`, `IS NULL`, `EXISTS` and `LIKE` do not carry the value: left as they are;
- anything else that reads the column (`concat`, `lower`, `||`, `jsonAgg`, `jsonBuildObject`, `->>`, a scalar subquery that computes something from it, an `sql` template that names the column by reference or by word, a `UNION` that puts it under another name, an output without a name) throws `RawResultNotScopedError` (`SUMAK_RESULT_NOT_SCOPED`), naming the output and the column. A column name sumak cannot resolve to a table counts as the column.

List `dataMasking` before any plugin that renames outputs: when an output that holds a configured column is not in the row under its own name, it throws. A view is not resolved to the tables behind it, so add a rule for the name the view gives the column.

`.many()`, `.one()`, `.first()`, `.stream()`, compiled queries, `db.prepared()` and `returning` behave the same. The rows of `db.raw` have no column map: by default (`raw: "throw"`) the plugin throws `RawResultNotScopedError` when rows come back and none of the configured columns is among them, instead of returning the data unmasked; `dataMasking({ rules, raw: "byName" })` masks the configured names and returns the other columns as they are.

## Other plugins

<!-- docs:use casl#casl -->

`defaults({ table: { column: () => value } })` fills a column a `values()` call left out; `validators({ table: { column: (value) => true | "message" } })` throws `ValidationError` for a bad value, and `validators({ table: true })` checks each value against its column (type, length, `oneOf`); `normalizeStrings({ table: { column: ["trim", "lower"] } })` rewrites string values (`lower`, `upper`, `trim`, `trimStart`, `trimEnd`, `emptyToNull`, `collapseWhitespace`, or a function); `debugLogger({ sink, filter, slowQueryMs, params })` logs compiled and executed queries, with parameters as types unless `params` is `"show"` or a function (see [Logging](./observability.md#logging-and-sensitive-columns)).

```ts
import { defaults, normalizeStrings, sumak, validators } from "sumak"
import { pgDialect } from "sumak/pg"

const db = sumak({
  dialect: pgDialect(),
  schema,
  plugins: [
    defaults({ users: { tenant_id: () => 5 } }),
    normalizeStrings({ users: { email: ["trim", "lower"] } }),
    validators({
      users: { name: (v) => (typeof v === "string" && v.length > 0) || "name is required" },
    }),
  ],
})

db.insertInto("users")
  .values({ name: "Alice", tenant_id: 5, email: "  ALICE@Example.com " })
  .toSQL()
// INSERT INTO "users" ("name", "tenant_id", "email") VALUES ($1, $2, $3)
// params: ["Alice",5,"alice@example.com"]
```

## Combining plugins

<!-- docs:setup
const currentTenantId = 7
-->

```ts norun
import {
  audit,
  caslAuthz,
  multiTenant,
  queryLimit,
  softDelete,
  subjectType,
  sumak,
  withSchema,
} from "sumak"
import { pgDialect } from "sumak/pg"

const db = sumak({
  dialect: pgDialect(),
  schema,
  plugins: [
    withSchema("public"),
    softDelete({ tables: ["users"] }),
    audit({ tables: ["users"] }),
    caslAuthz({ ability, subjects: { users: "User", posts: "Post" } }),
    multiTenant({ tables: ["users", "posts"], tenantId: () => currentTenantId }),
    subjectType({ tables: { users: "User", posts: "Post" } }),
    queryLimit({ maxRows: 5000 }),
  ],
})
```

> Plugins are plain factory functions (`softDelete(...)`, `audit(...)`, …) — no `new` keyword, no class imports. The plugin classes are internal. `db.use(...plugins)` returns a new instance with more plugins and leaves the original untouched.

## Request context

`db.withContext(value)` returns an instance on the same driver that carries a value for one request. Make one per request and keep one `db`:

```ts
import { multiTenant, sumak } from "sumak"
import { pgDialect } from "sumak/pg"

const app = sumak({
  dialect: pgDialect(),
  schema,
  plugins: [multiTenant({ tables: ["users"], tenantId: (ctx) => ctx.tenantId })],
})
const mine = app.withContext({ tenantId: 7 })

mine.selectFrom("users").select("id").toSQL()
// SELECT "id" FROM "users" WHERE ("tenant_id" = $1)
// params: [7]
```

- The functions `tenantId`, `ability`, `userId` and those of `defaults` receive it. Hooks read `ctx.context`, listeners `event.context`.
- Transactions, `use()` and `withSchema()` keep it.
- A compiled query keeps the context of the instance it was compiled on. Bind it to another one with `mine.prepared(query)`.
- A `log` function gets the value as it is, so do not print it whole if it holds a secret.
