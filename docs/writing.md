# Writing data

<!-- docs:use getting-started#instances -->

The examples use the schema and `db` of [Getting started](./getting-started.md#quick-start).

## INSERT

`values` takes one row or an array of rows. Columns that are generated, have a default or are nullable may be left out; the others are required by the type. Rows in one call may omit different optional columns: the gap is filled with `DEFAULT`. `values()`, `set()`, `doUpdate` and MERGE refuse a column the schema does not have and a generated column.

```ts
// One row
db.insertInto("users").values({ name: "Alice", email: "alice@example.com" }).toSQL()
// INSERT INTO "users" ("name", "email") VALUES ($1, $2)
// params: ["Alice","alice@example.com"]

// Several rows
db.insertInto("users")
  .values([
    { name: "Alice", email: "alice@example.com", age: 30 },
    { name: "Bob", email: "bob@example.com" },
  ])
  .toSQL()
// INSERT INTO "users" ("name", "email", "age") VALUES ($1, $2, $3), ($4, $5, DEFAULT)
// params: ["Alice","alice@example.com",30,"Bob","bob@example.com"]

// RETURNING: the row type is what you name
db.insertInto("users")
  .values({ name: "Alice", email: "alice@example.com" })
  .returning("id", "name")
  .toSQL()
// INSERT INTO "users" ("name", "email") VALUES ($1, $2) RETURNING "id", "name"
// params: ["Alice","alice@example.com"]

db.insertInto("users").values({ name: "Alice", email: "alice@example.com" }).returningAll().toSQL()
// INSERT INTO "users" ("name", "email") VALUES ($1, $2) RETURNING *
// params: ["Alice","alice@example.com"]

// INSERT ... SELECT: the columns are checked against the query's row type
db.insertInto("posts")
  .fromSelect(
    ["userId", "title"],
    db.selectFrom("users").select(({ users }) => ({ userId: users.id, title: users.name })),
  )
  .toSQL()
// INSERT INTO "posts" ("userId", "title") SELECT "id" AS "userId", "name" AS "title" FROM "users"
```

`.defaultValues()`, `.orIgnore()` and `.orReplace()` (SQLite), `.overridingSystemValue()` and `.overridingUserValue()` (PostgreSQL) cover the remaining forms. On PostgreSQL, `.values(rows, { strategy: "unnest" })` binds one array per column (`INSERT INTO … SELECT * FROM unnest($1::text[], $2::int4[])`), so the text and the number of parameters are the same for 1 and for 10,000 rows; every row has to give the same columns, as plain values, and an array column throws. Call `.overridingSystemValue()` before `.values()` to give a `generatedAlwaysAsIdentity()` column. `returning`, `returningAll` and the row-returning `many` / `one` / `first` exist where the database has `RETURNING` (PostgreSQL, SQLite) or `OUTPUT` (SQL Server, printed for you). On MySQL they do not compile.

## UPDATE

`set` takes values or a callback that sees the tables. `update` and `deleteFrom` **need `.where()` or `.allRows()`**: without either, `toSQL()` throws, so a forgotten filter cannot touch every row. The check runs on the statement that is about to print, after the plugins. A WHERE that filters nothing, such as ``where(sql`true`)``, counts as none, and a predicate a plugin adds does not count: with `multiTenant`, `update(...).set(...)` alone still throws, and `.allRows()` writes every row of the tenant. `db.softDelete(table)` and `db.restore(table)` follow the same rule.

```ts
db.update("users")
  .set({ active: false })
  .where(({ users }) => users.id.eq(1))
  .toSQL()
// UPDATE "users" SET "active" = $1 WHERE ("id" = $2)
// params: [false,1]

// Reference the row itself
db.update("posts")
  .set(({ posts }) => ({ views: posts.views.add(1) }))
  .where(({ posts }) => posts.id.eq(1))
  .returning("views")
  .toSQL()
// UPDATE "posts" SET "views" = ("views" + $1) WHERE ("id" = $2) RETURNING "views"
// params: [1,1]

// Every row, on purpose
db.update("posts").set({ published: false }).allRows().toSQL()
// UPDATE "posts" SET "published" = $1
// params: [false]
```

### UPDATE ... FROM

`from` takes a table, `db.values()` or a query named with `.as()`, on every database; MySQL and MariaDB get a join. Name the source first; then the callbacks see it. SQLite cannot return a column of the source.

```ts
db.update("posts")
  .from("users")
  .set(({ users }) => ({ title: users.name }))
  .where(({ posts, users }) => posts.userId.eq(users.id))
  .toSQL()
// UPDATE "posts" SET "title" = "users"."name" FROM "users" WHERE ("posts"."userId" = "users"."id")
```

## DELETE

```ts
db.deleteFrom("users")
  .where(({ users }) => users.id.eq(1))
  .toSQL()
// DELETE FROM "users" WHERE ("id" = $1)
// params: [1]

// DELETE ... USING, on every database: a join on MySQL and SQL Server, EXISTS on SQLite
db.deleteFrom("posts")
  .using("users")
  .where(({ posts, users }) => posts.userId.eq(users.id).and(users.active.eq(false)))
  .toSQL()
// DELETE FROM "posts" USING "users" WHERE (("posts"."userId" = "users"."id") AND ("users"."active" = $1))
// params: [false]

// Every row, on purpose
db.deleteFrom("posts").allRows().toSQL()
// DELETE FROM "posts"
```

`orderBy()` and `limit()` on an UPDATE or DELETE work on every database, for example to delete old rows in batches. They do not combine with `from`, `using` or a join.

```ts
db.deleteFrom("posts")
  .where(({ posts }) => posts.published.eq(false))
  .orderBy("id")
  .limit(100)
  .toSQL()
// WITH "sumak_rows" AS MATERIALIZED (SELECT "id" FROM "posts" WHERE ("published" = $1) ORDER BY "id" ASC LIMIT $2 FOR UPDATE) DELETE FROM "posts" WHERE ("id") IN (SELECT "id" FROM "sumak_rows")
// params: [false,100]
```

PostgreSQL needs a primary key in the schema for this. `orderBy()` without `limit()` throws on PostgreSQL and SQL Server.

## ON CONFLICT / Upsert

One method for every database: `onConflict(columns)` then `doNothing()` or `doUpdate(set, where?)`. It prints `ON CONFLICT` on PostgreSQL and SQLite, `ON DUPLICATE KEY UPDATE` on MySQL and a `MERGE … WITH (HOLDLOCK)` on SQL Server. `{ constraint }` is PostgreSQL only. The callback of `doUpdate` sees the table and `excluded`, the row that was not inserted. On MySQL `excluded.name` prints through a row alias; MariaDB has no alias and prints `VALUES(c)`.

```ts
db.insertInto("users")
  .values({ name: "Alice", email: "alice@example.com" })
  .onConflict(["email"])
  .doUpdate(({ excluded }) => ({ name: excluded.name }))
  .toSQL()
// INSERT INTO "users" ("name", "email") VALUES ($1, $2) ON CONFLICT ("email") DO UPDATE SET "name" = "excluded"."name"
// params: ["Alice","alice@example.com"]

db.insertInto("users")
  .values({ name: "Alice", email: "alice@example.com" })
  .onConflict(["email"])
  .doNothing()
  .toSQL()
// INSERT INTO "users" ("name", "email") VALUES ($1, $2) ON CONFLICT ("email") DO NOTHING
// params: ["Alice","alice@example.com"]

// Name a constraint instead of columns (PostgreSQL), and update only some rows
db.insertInto("users")
  .values({ name: "Alice", email: "alice@example.com" })
  .onConflict({ constraint: "users_email_key" })
  .doUpdate(
    ({ excluded }) => ({ name: excluded.name }),
    ({ users }) => users.active.eq(true),
  )
  .toSQL()
// INSERT INTO "users" ("name", "email") VALUES ($1, $2) ON CONFLICT ON CONSTRAINT "users_email_key" DO UPDATE SET "name" = "excluded"."name" WHERE ("users"."active" = $3)
// params: ["Alice","alice@example.com",true]
```

On MySQL the same statement prints the row alias `new` (`new_` when the table is called `new`), and an `INSERT ... SELECT` is read through a derived table named `new` with the target columns as its column list; the source select is not changed. An `INSERT` with no column list keeps `VALUES(c)`.

```sql
INSERT INTO `users` (`name`, `email`) VALUES (?, ?) AS `new`
  ON DUPLICATE KEY UPDATE `name` = `new`.`name`
```

- `onConflict()` without columns, then `doNothing()`, skips a row that breaks any unique key.
- **Partial unique index** (PostgreSQL, SQLite): name its predicate, `onConflict(["email"], { where: ({ users }) => users.active.eq(sql.lit(true)) })`. A bound value matches no index, so write constants with `sql.lit()`.
- **SQL Server.** The conflict columns are a primary key, a unique constraint or an unfiltered unique index in the schema, all NOT NULL and all in the insert; anything else throws. `excluded.c` needs `c` in the insert.

## MERGE (SQL:2003)

`mergeInto(target).using(source, on)`, then any of `whenMatched()`, `whenNotMatched()` and `whenNotMatchedBySource()` (SQL Server). Both sides are typed.

```ts
db.mergeInto("users")
  .using("posts", ({ users, posts }) => users.id.eq(posts.userId))
  .whenMatched()
  .update({ active: true })
  .whenNotMatched()
  .insert(({ posts }) => ({ name: posts.title, email: posts.title }))
  .toSQL()
// MERGE INTO "users" USING "posts" AS "posts" ON ("users"."id" = "posts"."userId") WHEN MATCHED THEN UPDATE SET "active" = $1 WHEN NOT MATCHED THEN INSERT ("name", "email") VALUES ("posts"."title", "posts"."title")
// params: [true]
```

MERGE exists on PostgreSQL (15+) and SQL Server. `mergeInto` does not compile on MySQL and SQLite. `returning` on MERGE needs `MERGE_RETURNING`: SQL Server, and PostgreSQL 17 (`pgDialect({ version: 17 })`).
