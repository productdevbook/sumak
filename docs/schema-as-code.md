# Schema as code

<!-- docs:use getting-started#instances -->

The examples use the schema and `db` of [Getting started](./getting-started.md#quick-start).

`defineSchema` holds everything the database has, not only tables, so one value describes it and the migration diff compares two of them ([#91](https://github.com/productdevbook/sumak/issues/91)). The objects are typed calls chained on the schema, so a view's rows and a function's arguments are known to `sumak`:

<!-- docs:prelude catalog -->

```ts
import { expr, defineSchema, integer, namedEnum, serial, sql, text } from "sumak"
import { arg, createFunction } from "sumak/ddl"

const role = namedEnum("user_role", ["admin", "member"])

const catalog = defineSchema({
  enums: [role],
  tables: {
    members: { id: serial().primaryKey(), name: text().notNull(), role: role.column().notNull() },
    orders: {
      id: serial().primaryKey(),
      owner: text().notNull(),
      price: integer().notNull(),
    },
  },
})
  .functions(() => ({
    withTax: createFunction("with_tax")
      .args({ net: arg("integer") })
      .returns("integer")
      .languageSql()
      .body(({ net }) => expr(net).mul(sql<number>`2`))
      .build(),
    guard: createFunction("guard_price")
      .returns("trigger")
      .languagePlpgsql()
      .rawBody(
        "BEGIN IF NEW.price <= 0 THEN RAISE EXCEPTION 'price must be positive'; END IF; RETURN NEW; END",
      )
      .build(),
  }))
  .views(({ db }) => ({
    admins: db
      .selectFrom("members")
      .where(({ members }) => members.role.eq("admin"))
      .select("id", "name"),
  }))
  .rls({ orders: "enable" })
  .triggers(({ createTrigger }) => [
    createTrigger("orders_guard")
      .on("orders")
      .before("INSERT")
      .forEachRow()
      .executeFunction("guard")
      .build(),
  ])
  .policies(({ createPolicy }) => [
    createPolicy("orders_owner")
      .on("orders")
      .for("SELECT")
      .using(sql`owner = current_setting('app.user')`)
      .build(),
  ])
```

Build the instance from it. Views are read like tables and functions are `db.fn.<key>(args)`, typed by their arguments and return type:

```ts
import { sumak } from "sumak"
import { pgDialect } from "sumak/pg"

const shop = sumak({ dialect: pgDialect(), schema: catalog })

shop.selectFrom("admins").select("id", "name").toSQL()
// SELECT "id", "name" FROM "admins"

shop
  .selectFrom("orders")
  .select(({ orders }) => ({ gross: shop.fn.withTax({ net: orders.price }) }))
  .toSQL()
// SELECT with_tax("price") AS "gross" FROM "orders"
```

From nothing to the schema, and later changes, are the same call:

<!-- docs:setup
import { sumak } from "sumak"
import { pgDialect } from "sumak/pg"

const shopLive = sumak({ dialect: pgDialect(), schema: catalog, driver })
-->

```ts norun
import { applyMigration } from "sumak/migrate"

await applyMigration(shopLive, {}, catalog) // create everything
```

## Keys

| Call or key                                              | Value                                                                                                  |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `tables`                                                 | Required. The columns of every table.                                                                  |
| `enums`                                                  | `namedEnum(...)[]`, or `{ name: ["a", "b"] }`.                                                         |
| `.views(({ db, materialized, fromSql }) => ({ … }))`     | Each view is a query on the tables and the views before it.                                            |
| `.functions(() => ({ key: createFunction(…).build() }))` | Called as `db.fn.key(args)`.                                                                           |
| `.triggers(({ createTrigger }) => [ … ])`                | `.executeFunction(key)` takes a function key defined above; `.body({ … })` is for the other databases. |
| `.rls({ table: "enable" \| "force" })`                   | Row-level security mode per table.                                                                     |
| `.policies(({ createPolicy }) => [ … ])`                 | `createPolicy(name).on(table)…build()`.                                                                |

`namedEnum(name, values).column()` is typed as the union of its values on select and insert. The name is an identifier or `schema.identifier`. A column from an enum that `enums` does not list throws.

`defineSchema` throws for: an enum listed twice or with duplicate values; a view with the name of a table; a duplicate function (same schema, name and input argument types; overloads differ), trigger (table and name) or policy (table and name); an `rls` table not in `tables`; a policy on a table without an `rls` entry (it would have no effect). A view's query cannot hold a bound value: use literals through `sql`.

## Indexes on a materialized view

`materialized(query, { indexes })` takes the indexes of a PostgreSQL materialized view. Their columns are those of the view's row, and an entry is what `indexes` of a table takes.

```ts
import { defineSchema, integer, sumak } from "sumak"
import { planMigration } from "sumak/migrate"
import { pgDialect } from "sumak/pg"

const stats = defineSchema({
  tables: { posts: { id: integer().primaryKey(), userId: integer().notNull() } },
}).views(({ db, materialized }) => ({
  authors: materialized(db.selectFrom("posts").distinct().select("userId"), {
    indexes: [{ name: "authors_user", columns: ["userId"], unique: true }],
  }),
}))

planMigration(sumak({ dialect: pgDialect(), schema: stats }), {}, stats)
```

The plan creates the table, and then:

```sql
CREATE MATERIALIZED VIEW "authors" AS SELECT DISTINCT "userId" FROM "posts"
CREATE UNIQUE INDEX "authors_user" ON "authors" ("userId")
```

- `REFRESH MATERIALIZED VIEW CONCURRENTLY` needs a unique index like this one.
- A later plan adds, changes or drops an index without a rebuild of the view. A drop needs `allowDestructive`. `concurrently` and [`concurrentIndexes`](./migrations.md#concurrent-indexes) apply to a view that exists.
- Without `indexes` a live view keeps the ones it has; `indexes: []` says it has none.
- `indexes` on a view that is not materialized throws `InvalidSchemaError`.

## What a diff does

- **Enums.** New values become `ALTER TYPE … ADD VALUE`, in position. Removing or reordering a value throws `EnumMigrationError`, unless `enumRebuild: true` is given with `allowDestructive: true`: then the type is created anew and every column is cast to it. A row that holds a removed value, or a view or policy on the column, fails the plan, and everything rolls back. A removed enum is dropped, and refused while a column of the target schema still uses it.
- **Views.** A changed view is `DROP` + `CREATE`, with the views that read it rebuilt too.
- **Functions.** A body, volatility, language, `strict`, security or parallel change is `CREATE OR REPLACE`. A changed return type, or argument name, mode or default, is `DROP` + `CREATE`; a removal is `DROP`. Everything that calls a dropped function (views, functions, policies) is dropped and recreated with it, and so are the triggers that execute it. Removing a function the target schema still calls throws.
- **Triggers.** A changed trigger is `DROP` + `CREATE`. White space and comments in a body are not a change.
- **RLS.** `enable`, `force`, back to `enable` (`NO FORCE`), or removed (`DISABLE`, after `NO FORCE` when it was forced).
- **Policies.** A changed role list, `USING` or `WITH CHECK` is `ALTER POLICY`. A changed command, permissive or restrictive kind, or a removed role list, `USING` or `WITH CHECK` is `DROP` + `CREATE`.

Order, so one transaction works. New values of an enum and renamed tables come first. Drops: policies, RLS, triggers, views, functions, then indexes and keys, columns, tables, enums. Creates: enums, tables, functions, views, triggers, RLS, policies. Functions and views are each ordered by what they call or read.

## Raw SQL entries

Definitions read from a catalog are text, not builder calls. The typed form has a place for that text:

```ts
import { defineSchema, serial, text } from "sumak"
import { sql } from "sumak"
import { createFunction } from "sumak/ddl"

const imported = defineSchema({
  tables: { members: { id: serial().primaryKey(), name: text().notNull() } },
})
  .functions(() => ({
    one: createFunction("one").returns("integer").languageSql().rawBody("SELECT 1").build(),
  }))
  .views((view) => ({
    memberNames: view.fromSql<{ id: number; name: string }>(sql`SELECT id, name FROM members`),
  }))
```

`fromSql` prints the query as written, and `rawBody(text)` prints the body verbatim between dollar quotes (the tag is chosen so the body cannot close it); set the language first. Their types are the ones you give. For new code use a typed view query, `.body()` or `.plpgsql()`. A dependency that exists only inside raw text is not ordered by the diff.

## What `allowDestructive` gates

Only data loss: `DROP TABLE`, `DROP COLUMN` and `DROP TYPE` throw `DestructiveMigrationError` unless `allowDestructive` is set, and are the steps `plan.hasDestructiveSteps` counts. Removing a view, function, trigger, policy or RLS entry is not gated. `allowDestructive: "ignore"` keeps all removed objects; changed ones are still rebuilt.

Limits: function calls are matched by name, so overloads and schema-qualified calls are not told apart; a function body that reads a view created in the same plan is created too early.

## Other dialects

Enums, functions, RLS and policies are PostgreSQL only. On MySQL, SQL Server and SQLite a schema that uses them throws `UnsupportedDialectFeatureError` when the plan compiles. Tables, views and triggers work everywhere.

A trigger runs a function on PostgreSQL. On the other databases it runs the statements of `.body()`, one text for each:

```ts
import { sql } from "sumak"
import { createTrigger } from "sumak/ddl"

createTrigger("posts_deleted")
  .on("posts")
  .after("DELETE")
  .body({
    mysql: sql`DELETE FROM post_tags WHERE post_id = OLD.id`,
    sqlite: sql`DELETE FROM post_tags WHERE post_id = OLD.id`,
    mssql: sql`DELETE FROM post_tags WHERE post_id IN (SELECT id FROM deleted)`,
  })
  .build()
```

- sumak writes `BEGIN … END` around the statements. MariaDB takes `mariadb`, or else `mysql`. A bound value throws.
- With `.triggers(...)` in the schema, a live trigger it does not have is dropped, so `migrate push` asks for `--allow-destructive`. Without it live triggers stay.
- SQL Server refuses `OUTPUT` on a table with an enabled trigger, so `.returning()` fails there (error 334).
