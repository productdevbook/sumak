# Schema

<!-- docs:use getting-started#instances -->

The examples use the schema and `db` of [Getting started](./getting-started.md#quick-start).

`defineSchema` takes the tables and, optionally, `casing`, [`relations`](./relations.md#relations), enums, namespaces (`schemas`), `sequences`, `roles`, `grants`, views, functions, triggers, row level security and policies. It returns one frozen value that `sumak()`, the migration diff, the CLI and `generateSchemaCode` all read. Namespaces, sequences, roles and tables in another database are in [Migrations](./migrations.md#namespaces-and-sequences).

## Columns

A column is **nullable unless you say otherwise**: `.notNull()` or `.primaryKey()` makes it required. The types follow the database.

```ts
import { defineSchema, integer, serial, text, timestamp, uuid, varchar } from "sumak"

const schema = defineSchema({
  tables: {
    accounts: {
      id: serial().primaryKey(), // number, set by the database
      uuid: uuid().notNull().unique(),
      handle: varchar(40).notNull(),
      bio: text(), // string | null
      score: integer().notNull().defaultTo(0), // optional on insert
      createdAt: timestamp().notNull(),
    },
  },
})
```

- `serial()` and `bigserial()` are auto-increment integers. They are **not** a primary key: write `serial().primaryKey()`.
- `.defaultTo(value)` makes the column optional on insert. `.generatedAlwaysAs(expression)` leaves it out of insert and update. `.generatedAlwaysAsIdentity()`, `.generatedByDefaultAsIdentity()`, `.$defaultFn()` and `.$onUpdate()` are below.
- `.references("table", "column")` is a foreign key. Both names are checked against the schema.
- `.deferrable()`, `.collate()` and `.onUpdateNow()` depend on the database: see [Keys checked at commit](#keys-checked-at-commit), [Collation](#collation) and [A timestamp the database updates](#a-timestamp-the-database-updates).
- Also: `.unique()`, `.check()`, `.onDelete()`, `.onUpdate()`, `.comment()`, and `.sensitive()`, which keeps the column's values out of [logs and spans](./observability.md#logging-and-sensitive-columns). Table level constraints, composite keys and indexes go through `defineTable(name, columns, { constraints, indexes })`.

The factories are `integer`, `bigint`, `smallint`, `serial`, `bigserial`, `text`, `varchar`, `char`, `boolean`, `timestamp`, `timestamptz`, `date`, `time`, `interval`, `uuid`, `json`, `jsonb`, `numeric`, `real`, `doublePrecision`, `bytea` and `enumType`. Import them from `sumak`. [Data types per dialect](./data-types.md) shows what each one prints and reads.

### Column names

A column has a TypeScript key and a database name. By default they are the same. `casing: "snake_case"` prints every key in snake case, and `.name()` sets one column's database name; `.name()` wins over `casing`. Table names are never cased: the key is the table's name.

```ts
import { defineSchema, serial, sumak, text, timestamp } from "sumak"
import { pgDialect } from "sumak/pg"

const schema = defineSchema({
  casing: "snake_case",
  tables: {
    users: {
      id: serial().primaryKey(),
      userName: text().notNull(), // "user_name"
      createdAt: timestamp(), // "created_at"
      nickName: text().name("nick"), // "nick"
    },
  },
})
const db = sumak({ dialect: pgDialect(), schema })

db.selectFrom("users").select("userName", "createdAt").toSQL()
// SELECT "user_name" AS "userName", "created_at" AS "createdAt" FROM "users"
```

Queries, hooks, plugin options and result rows use the keys; SQL, DDL, indexes, constraints, `generateDDL` and migrations use the database names. `selectAll()` and `returningAll()` come back under the keys. Two keys that print one name throw `InvalidSchemaError` at `defineSchema()`. In `renames`, `typeMigrations` and `backfill` a column is its database name. `sumak introspect` writes `casing: "snake_case"` when every column of the live schema fits it (`--casing auto|snake_case|none`). A plugin's default column (`deleted_at`, `tenant_id`, `created_at`, `version`, ...) is a database name: it must exist on every listed table, or `sumak()` throws `InvalidConfigError`. To read snake_case rows as camelCase, use `casing` instead of a plugin.

### Custom column types and `$type`

`customType` makes a column factory for a database type the built-in factories do not have. `dataType` is one name for every dialect, or a name per dialect; `codec` says how a value is bound and read back.

```ts
import { customType, defineSchema, serial, text } from "sumak"

const citext = customType<{ data: string }>({ dataType: { pg: "citext", mysql: "varchar(255)" } })
const vector = customType<{ data: number[]; config: number }>({
  dataType: (n) => ({ pg: `vector(${n})` }),
  codec: {
    name: "vector",
    encode: (v) => `[${v.join(",")}]`,
    decode: (v) => JSON.parse(String(v)) as number[],
  },
})

type UserId = string & { readonly __brand: "UserId" }

const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      email: citext().notNull().unique(),
      ref: text().$type<UserId>(),
      embedding: vector(3),
    },
  },
})
```

A dialect that `dataType` names no type for throws `UnsupportedDialectFeatureError` when DDL is printed (`generateDDL`, `diffSchemas`, `planMigration`); queries on the column still compile. A spec without `dataType` throws `InvalidSchemaError`.

`$type<V>()` narrows the select, insert and update types of a column to `V`, which must extend the column's type. It changes neither the DDL nor the codec. A brand does not travel through `.references()`: a foreign-key column is typed by its own factory, so write `$type<UserId>()` on the referencing column too.

### Identity columns

`integer()`, `smallint()` and `bigint()` can be identity columns: the database numbers the rows. The column is NOT NULL and is not a primary key by itself.

```ts
import { bigint, defineSchema, integer, text } from "sumak"

const schema = defineSchema({
  tables: {
    tickets: {
      id: integer().generatedAlwaysAsIdentity({ startWith: 1000 }).primaryKey(),
      title: text().notNull(),
    },
  },
})
// PostgreSQL: "id" integer GENERATED ALWAYS AS IDENTITY (START WITH 1000) PRIMARY KEY NOT NULL
// SQL Server: [id] int IDENTITY(1000,1) PRIMARY KEY NOT NULL

bigint().generatedByDefaultAsIdentity() // an insert may set the value; PostgreSQL only
```

- `generatedAlwaysAsIdentity()`: the column is absent from insert and update rows, like `generatedAlwaysAs`; writing it throws `GeneratedColumnError`. `.overridingSystemValue()` before `.values()` lets an insert give it (PostgreSQL).
- `generatedByDefaultAsIdentity()`: optional on insert, writable on update. PostgreSQL only; SQL Server refuses it when DDL is printed (an IDENTITY column there refuses a value), and the message names `generatedAlwaysAsIdentity()`.
- Options: `startWith`, `incrementBy`; PostgreSQL also `minValue`, `maxValue`, `cache` and `cycle`. SQL Server takes the first two and throws `UnsupportedDialectFeatureError` for the rest. MySQL and SQLite throw it for any identity column and name `serial()`.
- A column cannot be an identity and also have `.defaultTo()` or `generatedAlwaysAs()`: `defineSchema()` throws `InvalidSchemaError`.
- A migration compares the kind (always or by default), not the options: they are creation parameters. A `serial` that becomes an identity column is four steps in one plan, not gated by `allowDestructive`: `DROP DEFAULT`, `DROP SEQUENCE`, `ADD GENERATED` and a `setval` that moves the sequence past the rows that exist. `ALWAYS` and `BY DEFAULT` swap with `SET GENERATED`. An identity column that becomes a `serial` throws `InvalidMigrationPlanError`; one that becomes a plain column is `DROP IDENTITY` and needs `allowDestructive`. SQL Server cannot add or change an IDENTITY in place (`InvalidMigrationPlanError`: rebuild the table); its `IDENTITY(1,1)` is a `serial()`.
- `introspectPg` and `sumak introspect` write `generatedAlwaysAsIdentity()` or `generatedByDefaultAsIdentity()`, with `startWith` and `incrementBy` when they are not 1.

### Application-side defaults

`$defaultFn(fn)` makes the column optional on insert and binds `fn()` once per row that lacks it. `$onUpdate(fn)` appends `column = fn()` to every UPDATE, upsert update, MERGE update, `softDelete()` and `restore()` that does not set the column. The value goes through the column's codec like any other.

<!-- docs:setup
const crypto = { randomUUID: () => "018f4a2e-6c1b-7d3e-9f50-2a7b8c9d0e1f" }
const Date = class extends globalThis.Date {
  constructor() {
    super("2026-01-31T09:30:00.000Z")
  }
}
-->

```ts
import { defineSchema, sumak, text, timestamp, uuid } from "sumak"
import { pgDialect } from "sumak/pg"

const schema = defineSchema({
  casing: "snake_case",
  tables: {
    notes: {
      id: uuid()
        .notNull()
        .$defaultFn(() => crypto.randomUUID())
        .primaryKey(),
      body: text().notNull(),
      updatedAt: timestamp().$onUpdate(() => new Date()),
    },
  },
})
const db = sumak({ dialect: pgDialect(), schema })

db.insertInto("notes").values({ body: "hi" }).toSQL()
// INSERT INTO "notes" ("body", "id") VALUES ($1, $2)
// params: ["hi","018f4a2e-6c1b-7d3e-9f50-2a7b8c9d0e1f"]

db.update("notes")
  .set({ body: "yo" })
  .where(({ notes }) => notes.body.eq("hi"))
  .toSQL()
// UPDATE "notes" SET "body" = $1, "updated_at" = $2 WHERE ("body" = $3)
// params: ["yo","2026-01-31T09:30:00.000Z","hi"]
```

- The function runs when the statement is built (`toSQL()`, `.many()`, `.exec()`, `.stream()`), once per row, never when the builder is made. A key in the row wins, `null` included; a key whose value is `undefined` counts as absent. A function that returns `undefined` throws `InvalidParameterError` naming the column; one that throws propagates.
- In a `toCompiled()` query or `db.prepared()` the value is read at each call, and `.sql` shows a placeholder.
- It does not run for `insertInto().fromSelect()`, `.defaultValues()`, `onConflict().doNothing()` or DELETE.
- Neither changes the DDL, the diff or the introspected code. `$defaultFn` may be combined with `.defaultTo()`: the function wins when the call omits the column.
- `audit()` stamps `updated_at` with `CURRENT_TIMESTAMP` in SQL and skips a column the statement already sets; use `audit()` or `$onUpdate` for a column, not both.

### A timestamp the database updates

`.onUpdateNow()` is `ON UPDATE CURRENT_TIMESTAMP` on MySQL and MariaDB: every UPDATE that changes the row and does not set the column sets it to the current time, also one that does not come from sumak.

```ts
import { defineSchema, serial, sql, timestamp } from "sumak"

const schema = defineSchema({
  tables: {
    notes: {
      id: serial().primaryKey(),
      updatedAt: timestamp()
        .notNull()
        .defaultTo(sql`CURRENT_TIMESTAMP`)
        .onUpdateNow(),
    },
  },
})
// MySQL, MariaDB: `updatedAt` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)
```

The column is a `timestamp()`, a `timestamptz()` or a `customType` that is `timestamp` or `datetime` on MySQL; the clause gets its precision. Another column throws `InvalidSchemaError`, and another database throws `UnsupportedDialectFeatureError` when DDL is printed: use `$onUpdate()` or a trigger there. A live column that has the clause keeps it, with a warning, while the schema does not mention it; `.onUpdateNow(false)` takes it off.

### Keys checked at commit

`.deferrable({ initiallyDeferred: true })` after `.references()` checks the foreign key when the transaction commits, so two rows can point at each other. PostgreSQL and SQLite have it.

```ts
import { defineSchema, integer } from "sumak"

const schema = defineSchema({
  tables: {
    nodes: {
      id: integer().primaryKey(),
      parent: integer().references("nodes", "id").deferrable({ initiallyDeferred: true }),
    },
  },
})
// PostgreSQL, SQLite: "parent" integer REFERENCES "nodes"("id") DEFERRABLE INITIALLY DEFERRED
```

- `.deferrable()` alone checks the key at each statement, until the transaction runs `SET CONSTRAINTS … DEFERRED` (PostgreSQL).
- A unique key takes the same value on PostgreSQL: `.unique({ deferrable: true })`, or `deferrable` on an entry of `uniques`. Such a key cannot be the target of `onConflict()` or of a foreign key. An entry of `foreignKeys` takes `deferrable` too.
- Another database throws `UnsupportedDialectFeatureError` when DDL is printed.
- A migration changes a foreign key in place on PostgreSQL (`ALTER CONSTRAINT`), and rebuilds the table on SQLite. A unique key is dropped and added again.
- A live key that is deferrable stays so, with a warning, while the schema does not mention it. `.deferrable(false)` changes it back.

### Collation

`.collate()` sets how the values of a text column compare and sort, in every query and index. One name is used on every database; a record names one for each.

```ts
import { defineSchema, varchar } from "sumak"

const schema = defineSchema({
  tables: {
    users: {
      email: varchar(255)
        .notNull()
        .collate({ pg: "und-x-icu", mysql: "utf8mb4_bin", sqlite: "NOCASE" }),
    },
  },
})
// PostgreSQL: "email" varchar(255) COLLATE "und-x-icu" NOT NULL
// MySQL, MariaDB: `email` varchar(255) COLLATE utf8mb4_bin NOT NULL
// SQLite: "email" varchar(255) COLLATE "NOCASE" NOT NULL
```

- Printing DDL for a database the record lacks throws `UnsupportedDialectFeatureError`. A column that holds no text throws `InvalidSchemaError`.
- A change alters the column, and rebuilds the table on SQLite. The database builds the indexes of the column again, and a unique one fails when two values become equal; [`lintPlan()`](./migrations.md#steps-that-block-or-lose-data-lintplan) reports it, except on SQLite. SQL Server refuses the change while an index, a CHECK or a computed column uses the column.
- A live column that has a collation of its own keeps it, with a warning, while the schema does not mention it. To go back to the default, name it: `"default"` on PostgreSQL, `"BINARY"` on SQLite, and on MySQL and SQL Server the collation of the table or the database.
- For one query, use [`.collate()` of an expression](./expressions.md).

## Computed fields

`withComputed()` gives an expression over the columns of one table a name. A query reads it like a column:

```ts
import { defineSchema, serial, sql, sumak, text, withComputed } from "sumak"
import { pgDialect } from "sumak/pg"

const schema = withComputed(
  defineSchema({
    tables: {
      users: { id: serial().primaryKey(), first: text().notNull(), last: text().notNull() },
    },
  }),
  { users: ({ users }) => ({ fullName: sql<string>`${users.first} || ' ' || ${users.last}` }) },
)
const db = sumak({ dialect: pgDialect(), schema })

db.selectFrom("users").select("id", "fullName").orderBy("fullName").toSQL()
// SELECT "id", ("users"."first" || ' ' || "users"."last") AS "fullName" FROM "users" ORDER BY "fullName" ASC

db.selectFrom("users")
  .select("id")
  .where(({ users }) => users.fullName.eq("Ada Lovelace"))
  .toSQL()
// SELECT "id" FROM "users" WHERE (("users"."first" || ' ' || "users"."last") = $1)
// params: ["Ada Lovelace"]
```

- The database does not know the field: a migration does not see it, `selectAll()` leaves it out and no write takes it. For a value the database stores, use `.generatedAlwaysAs()` on a column.
- A second `withComputed()` can use the fields of the first. Call it before `.views()` when a view reads a field.
- A name that is a column or a relation of the table throws `InvalidSchemaError`.

## Partitioned tables

On PostgreSQL `partitionBy` splits a table by `range`, `list` or `hash`, and `partitions` names the parts:

```ts
import { defineSchema, defineTable, integer, timestamptz } from "sumak"

const schema = defineSchema({
  tables: {
    events: defineTable(
      "events",
      { id: integer().notNull(), at: timestamptz().notNull() },
      {
        constraints: { primaryKey: ["id", "at"] },
        partitionBy: { range: ["at"] },
        partitions: {
          events_2026: { from: "2026-01-01T00:00:00Z", to: "2027-01-01T00:00:00Z" },
          events_rest: "default",
        },
      },
    ),
  },
})
// PostgreSQL: CREATE TABLE "events" ("id" integer NOT NULL, "at" timestamptz NOT NULL, PRIMARY KEY ("id", "at")) PARTITION BY RANGE ("at")
// PostgreSQL: CREATE TABLE "events_2026" PARTITION OF "events" FOR VALUES FROM ('2026-01-01T00:00:00Z') TO ('2027-01-01T00:00:00Z')
// PostgreSQL: CREATE TABLE "events_rest" PARTITION OF "events" DEFAULT
```

- You query `events`; PostgreSQL finds the partition.
- `from` belongs to a partition and `to` does not. An end you leave out is open. Write an offset in the bounds of a `timestamptz()` column, or they depend on the time zone of the session.
- A list partition is `{ in: ["eu", null] }`, a hash partition `{ modulus: 4, remainder: 0 }`.
- A primary key or a unique key must hold every column of `partitionBy`.
- Without `partitions` a migration leaves the partitions of the database alone, for a tool that makes them, such as pg_partman. `{}` says that there are none.
- A migration creates a new partition and drops one you removed, with its rows, so that needs `allowDestructive`. New bounds are a `DETACH` and an `ATTACH`. Another `partitionBy` throws `InvalidMigrationPlanError`.
- A new partition makes PostgreSQL scan and lock the default partition.
- Another database throws `UnsupportedDialectFeatureError` when DDL is printed; queries work.
- `sumak/ddl` has `.partitionBy()` and `.partitionOf()` on `createTable()`, and `.attachPartition()` and `.detachPartition()` on `alterTable()`.

## Enumerated text columns

```ts
import { defineSchema, serial, text } from "sumak"

const schema = defineSchema({
  tables: {
    orders: { id: serial().primaryKey(), status: text().oneOf(["draft", "paid"]).notNull() },
  },
})
// status: "draft" | "paid"
// PostgreSQL, SQLite: "status" text NOT NULL CONSTRAINT "orders_status_check" CHECK (("status" IN ('draft', 'paid')))
// SQL Server:         [status] nvarchar(max) NOT NULL CONSTRAINT [orders_status_check] CHECK (([status] IN (N'draft', N'paid')))
// MySQL:              `status` enum('draft','paid') NOT NULL
```

`oneOf` works on `text`, `varchar` and `char`. `enumType(...values)` is an alias, and a `namedEnum` column prints this form on MySQL, SQLite and SQL Server (PostgreSQL keeps its type). Adding a value diffs to `DROP CONSTRAINT` then `ADD CONSTRAINT` (`MODIFY COLUMN` on MySQL) and is not destructive; SQLite below 3.53 [rebuilds the table](./migrations.md#sqlite-table-rebuilds) instead. MySQL outside strict mode stores `''` for a value not in the list; sumak does not set `sql_mode`.

## Row types (`InferSelectModel`, etc.)

Three helpers give the row shapes of one table, for function arguments, API responses and form payloads:

```ts
import { defineSchema, serial, text, boolean, integer } from "sumak"
import type { InferSelectModel, InferInsertModel, InferUpdateModel } from "sumak"

const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      active: boolean().notNull().defaultTo(true),
      age: integer(),
    },
  },
})

type User = InferSelectModel<typeof schema.tables.users>
//   { id: number; name: string; active: boolean; age: number | null }

type NewUser = InferInsertModel<typeof schema.tables.users>
//   { name: string; id?: number; active?: boolean; age?: number | null }

type UserUpdate = InferUpdateModel<typeof schema.tables.users>
//   { id?: number; name?: string; active?: boolean; age?: number | null }
```

`InferSelectModel` keeps every column required and nullable columns as `T | null`. `InferInsertModel` makes generated, defaulted and nullable columns optional. `InferUpdateModel` makes every column optional.

The row of a query is `InferRow`. `$notNull`, `$narrowType` and `$castTo` change that type and nothing else: no value is checked.

```ts
import type { InferRow } from "sumak"

const active = db.selectFrom("users").select("id", "age")
type ActiveUser = InferRow<typeof active>
//   { id: number; age: number | null }

active.$notNull<"age">() // age: number
active.$narrowType<{ age: 18 | 21 }>() // must fit the current type
active.$castTo<{ id: number; age: number }>() // any type
```

## Validators from the schema

`sumak/validate` turns a table into a [Standard Schema](https://standardschema.dev), which form, router and RPC libraries accept.

```ts
import { defineSchema, integer, serial, text, varchar } from "sumak"
import { insertSchema } from "sumak/validate"

const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: varchar(20).notNull(),
      role: text().notNull().oneOf(["admin", "member"]).defaultTo("member"),
      age: integer(),
    },
  },
})

const newUser = insertSchema(schema, "users")
newUser["~standard"].validate({ name: "Ada" }) // { value: { name: "Ada" } }
newUser["~standard"].validate({ role: "root" }) // { issues }, one for "name" and one for "role"
```

- `insertSchema` requires every NOT NULL column without a default and refuses an unknown key and a generated column. `updateSchema` makes every column optional. `selectSchema` is the row as read.
- All issues come at once, each with `path: [column]`. A message never holds the value, and the value is returned unchanged.
- `numeric` takes a finite number or a decimal string. A `customType` column takes any value but null.

## Enums, views, functions

`namedEnum(name, values)` is a PostgreSQL enum whose `.column()` is typed as the union of its values. Views are written as queries on the tables and the views before them; a view's row type is the row of its query, and a view can be selected from and joined but not written. See [Schema as code](./schema-as-code.md#schema-as-code).
