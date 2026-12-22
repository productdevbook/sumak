# Schema Builder (DDL)

<!-- docs:use getting-started#instances -->

The examples use the schema and `db` of [Getting started](./getting-started.md#quick-start).

The DDL builders live in `sumak/ddl`, so importing `sumak` does not bundle them. `ddl(db)` returns the schema builder for the instance's dialect, `compileDDL(db, node)` prints a DDL node, and `generateDDL(db)` prints the statements that create the schema. The instance supplies the dialect and the schema.

## CREATE TABLE

```ts
import { sql } from "sumak"
import { compileDDL, ddl } from "sumak/ddl"

const schemaBuilder = ddl(db)

compileDDL(
  db,
  schemaBuilder
    .createTable("accounts")
    .ifNotExists()
    .addColumn("id", "serial", (c) => c.primaryKey())
    .addColumn("name", "varchar(255)", (c) => c.notNull())
    .addColumn("email", "varchar", (c) => c.unique().notNull())
    .addColumn("active", "boolean", (c) => c.defaultTo(sql.lit(true).node))
    .build(),
)
// CREATE TABLE IF NOT EXISTS "accounts" ("id" serial PRIMARY KEY, "name" varchar(255) NOT NULL, "email" varchar NOT NULL UNIQUE, "active" boolean DEFAULT TRUE)

// Foreign key with ON DELETE CASCADE
compileDDL(
  db,
  schemaBuilder
    .createTable("items")
    .addColumn("id", "serial", (c) => c.primaryKey())
    .addColumn("account_id", "integer", (c) =>
      c.notNull().references("accounts", "id").onDelete("CASCADE"),
    )
    .build(),
)
// CREATE TABLE "items" ("id" serial PRIMARY KEY, "account_id" integer NOT NULL REFERENCES "accounts"("id") ON DELETE CASCADE)

// Composite primary key
compileDDL(
  db,
  schemaBuilder
    .createTable("order_items")
    .addColumn("order_id", "integer")
    .addColumn("product_id", "integer")
    .addPrimaryKeyConstraint("pk_order_items", ["order_id", "product_id"])
    .build(),
)
// CREATE TABLE "order_items" ("order_id" integer, "product_id" integer, CONSTRAINT "pk_order_items" PRIMARY KEY ("order_id", "product_id"))
```

## ALTER TABLE

```ts
import { compileDDL, ddl } from "sumak/ddl"

const schemaBuilder = ddl(db)

compileDDL(
  db,
  schemaBuilder
    .alterTable("users")
    .addColumn("nick", "text", (c) => c.notNull())
    .build(),
)
// ALTER TABLE "users" ADD COLUMN "nick" text NOT NULL
compileDDL(db, schemaBuilder.alterTable("users").dropColumn("age").build())
// ALTER TABLE "users" DROP COLUMN "age"
compileDDL(db, schemaBuilder.alterTable("users").renameColumn("name", "full_name").build())
// ALTER TABLE "users" RENAME COLUMN "name" TO "full_name"
compileDDL(db, schemaBuilder.alterTable("users").renameTo("people").build())
// ALTER TABLE "users" RENAME TO "people"
compileDDL(
  db,
  schemaBuilder
    .alterTable("users")
    .alterColumn("age", { type: "set_data_type", dataType: "bigint" })
    .build(),
)
// ALTER TABLE "users" ALTER COLUMN "age" SET DATA TYPE bigint
compileDDL(
  db,
  schemaBuilder.alterTable("users").alterColumn("name", { type: "set_not_null" }).build(),
)
// ALTER TABLE "users" ALTER COLUMN "name" SET NOT NULL
```

## CREATE INDEX

```ts
import { sql } from "sumak"
import { compileDDL, ddl } from "sumak/ddl"

const schemaBuilder = ddl(db)

compileDDL(db, schemaBuilder.createIndex("idx_users_name").on("users").column("name").build())
// CREATE INDEX "idx_users_name" ON "users" ("name")
compileDDL(db, schemaBuilder.createIndex("uq_email").unique().on("users").column("email").build())
// CREATE UNIQUE INDEX "uq_email" ON "users" ("email")

// Multi-column with direction
compileDDL(
  db,
  schemaBuilder
    .createIndex("idx_multi")
    .on("users")
    .column("name", "ASC")
    .column("age", "DESC")
    .build(),
)
// CREATE INDEX "idx_multi" ON "users" ("name" ASC, "age" DESC)

// GIN index (PostgreSQL)
compileDDL(
  db,
  schemaBuilder.createIndex("idx_title").on("posts").column("title").using("gin").build(),
)
// CREATE INDEX "idx_title" ON "posts" USING gin ("title")

// Partial index
compileDDL(
  db,
  schemaBuilder
    .createIndex("idx_active")
    .on("users")
    .column("email")
    .where(sql<boolean>`active = true`)
    .build(),
)
// CREATE INDEX "idx_active" ON "users" ("email") WHERE active = true
```

An index column is a key, or `{ column | expression, direction, nulls, opclass, collate, prefix }`; an index also takes `include` and `with` (`WITH (fillfactor = 70)`). In a schema the keys are TypeScript keys and print as database names:

```ts
import { defineSchema, defineTable, serial, sql, text, timestamp } from "sumak"

const users = defineTable(
  "users",
  { id: serial().primaryKey(), email: text(), createdAt: timestamp(), name: text() },
  {
    indexes: [
      {
        name: "users_lower_email",
        columns: [
          { expression: sql`lower(email)`, opclass: "text_pattern_ops" },
          { column: "createdAt", direction: "desc", nulls: "last" },
        ],
        include: ["name"],
        with: { fillfactor: 70 },
      },
    ],
  },
)
const schema = defineSchema({ tables: { users } })
// CREATE INDEX "users_lower_email" ON "users" ((lower(email)) "text_pattern_ops", "createdAt" DESC NULLS LAST) INCLUDE ("name") WITH (fillfactor = 70)
```

`include` is PostgreSQL and SQL Server; `opclass`, `nulls` and `with` are PostgreSQL; `prefix` (`` `email`(10) ``) is MySQL; `collate` is PostgreSQL and SQLite; `expression` is PostgreSQL, MySQL and SQLite. Another dialect throws `UnsupportedDialectFeatureError`. `diffSchemas` replaces an index whose definition changed with `DROP INDEX` then `CREATE INDEX`.

## CREATE VIEW and DROP

```ts
import { compileDDL, ddl } from "sumak/ddl"

const schemaBuilder = ddl(db)
const activeUsers = db.selectFrom("users").select("id", "name").build()

compileDDL(db, schemaBuilder.createView("active_users").asSelect(activeUsers).build())
// CREATE VIEW "active_users" AS SELECT "id", "name" FROM "users"
compileDDL(db, schemaBuilder.createView("stats").materialized().asSelect(activeUsers).build())
// CREATE MATERIALIZED VIEW "stats" AS SELECT "id", "name" FROM "users"
compileDDL(
  db,
  schemaBuilder
    .createView("my_view")
    .orReplace()
    .columns("id", "name")
    .asSelect(activeUsers)
    .build(),
)
// CREATE OR REPLACE VIEW "my_view" ("id", "name") AS SELECT "id", "name" FROM "users"

compileDDL(db, schemaBuilder.dropTable("users").ifExists().cascade().build())
// DROP TABLE IF EXISTS "users" CASCADE
compileDDL(db, schemaBuilder.dropIndex("idx_name").ifExists().build())
// DROP INDEX IF EXISTS "idx_name"
compileDDL(db, schemaBuilder.dropView("my_view").materialized().ifExists().build())
// DROP MATERIALIZED VIEW IF EXISTS "my_view"
```

The query of a `CREATE VIEW` goes through the plugins, so a view over a `multiTenant` table does not capture every tenant's rows.

## Sequences

PostgreSQL, SQL Server and MariaDB have sequences; MySQL and SQLite throw.

```ts
import { sumak } from "sumak"
import { compileDDL, ddl } from "sumak/ddl"
import { mysqlDialect } from "sumak/mysql"

const maria = sumak({ dialect: mysqlDialect({ flavor: "mariadb" }), schema })
const schemaBuilder = ddl(maria)

compileDDL(
  maria,
  schemaBuilder.createSequence("order_no").start(1000).increment(1).noCycle().build(),
)
// CREATE SEQUENCE `order_no` INCREMENT BY 1 START WITH 1000 NOCYCLE
compileDDL(maria, schemaBuilder.alterSequence("order_no").restartWith(5000).noCache().build())
// ALTER SEQUENCE `order_no` RESTART WITH 5000 NOCACHE
compileDDL(maria, schemaBuilder.dropSequence("order_no").ifExists().build())
// DROP SEQUENCE IF EXISTS `order_no`
```

Some options do not exist everywhere, and throw where they do not:

| Option                                 | PostgreSQL | SQL Server | MariaDB   |
| -------------------------------------- | ---------- | ---------- | --------- |
| `ifNotExists()`, `ifExists()` on ALTER | yes        | no         | yes       |
| `dataType()` on CREATE                 | yes        | yes        | from 11.5 |
| `dataType()` on ALTER                  | yes        | no         | no        |
| `start()` on ALTER                     | yes        | no         | yes       |
| `noCache()` on ALTER                   | no         | yes        | yes       |
| `ownedBy()`, `cascade()` on DROP       | yes        | no         | no        |

`sequences` of `defineSchema()` and `nextval()` are PostgreSQL only. On MariaDB and SQL Server, read the next number with `NEXT VALUE FOR` in a `sql` template.

## Generate from the schema

```ts
import { generateDDL } from "sumak/ddl"

const statements = generateDDL(db) // CompiledQuery[]
const safe = generateDDL(db, { ifNotExists: true })
```

`generateDDL` keeps composite keys, checks, generated columns and expression defaults, and returns a `CREATE INDEX` statement after each table for the indexes it declares. Namespaces, sequences, roles and enums come before the tables, grants after them. With `ifNotExists` an enum is created in a `DO` block that ignores an existing type. For the schema at the top:

```sql
CREATE TABLE "users" ("id" serial PRIMARY KEY NOT NULL, "name" text NOT NULL, "email" text NOT NULL UNIQUE, "age" integer, "active" boolean NOT NULL DEFAULT TRUE, "managerId" integer, "meta" jsonb)
CREATE TABLE "posts" ("id" serial PRIMARY KEY NOT NULL, "userId" integer NOT NULL REFERENCES "users"("id"), "title" text NOT NULL, "views" integer NOT NULL DEFAULT 0, "published" boolean NOT NULL DEFAULT FALSE)
```

**Column types per dialect.** DDL prints each database's own type. PostgreSQL uses the factory's name; where another database needs something else:

| Factory                | SQLite    | MySQL                             | SQL Server                       |
| ---------------------- | --------- | --------------------------------- | -------------------------------- |
| `serial` / `bigserial` | `integer` | `int` / `bigint` `AUTO_INCREMENT` | `int` / `bigint` `IDENTITY(1,1)` |
| `boolean`              | as is     | as is                             | `bit`                            |
| `text`                 | as is     | as is, not as a key               | `nvarchar(max)`, not as a key    |
| `varchar(n)`           | as is     | as is                             | `nvarchar(n)`                    |
| `char(n)`              | as is     | as is                             | `nchar(n)`                       |
| `timestamp`            | as is     | `datetime(6)`                     | `datetime2`                      |
| `timestamptz`          | as is     | `datetime(6)`                     | `datetimeoffset`                 |
| `doublePrecision`      | as is     | as is                             | `float`                          |
| `uuid`                 | `text`    | `char(36)`                        | `uniqueidentifier`               |
| `json` / `jsonb`       | `text`    | `json`                            | `nvarchar(max)`                  |
| `bytea`                | `blob`    | `longblob`                        | `varbinary(max)`                 |
| `interval`             | throws    | throws                            | throws                           |

A unique, primary key or indexed `text` column throws on MySQL and SQL Server: use `varchar(n)`. A type name that no factory produces is printed as written. An auto-increment column that is not a key throws on SQLite and MySQL. SQL Server names its constraints `<table>_<column>_key`, `_check` and `_fkey`, as PostgreSQL does.
