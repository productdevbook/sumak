# Coming from Kysely

The Kysely code on this page is type-checked against `kysely` 0.29. It uses PostgreSQL with `pg`. Kysely's own documentation is at [kysely.dev](https://kysely.dev/docs/intro).

Both libraries are query builders: a chain of methods is one SQL statement, and the row has what you selected. These are the differences you meet first:

| Kysely                                             | sumak                                                                      |
| -------------------------------------------------- | -------------------------------------------------------------------------- |
| the database is an interface you write or generate | the database is a value, `defineSchema()`, and migrations are made from it |
| `.where("age", ">=", 18)`                          | `.where(({ users }) => users.age.gte(18))`                                 |
| `.select(["id", "name"])`                          | `.select("id", "name")`                                                    |
| `.execute()`                                       | `.many()` for rows, `.exec()` for a write that returns none                |
| `.executeTakeFirst()`, `undefined` for no row      | `.first()`, `null` for no row                                              |
| `.executeTakeFirstOrThrow()`                       | `.one()`, which also throws for more than one row                          |
| `.compile()` gives `sql` and `parameters`          | `.toSQL()` gives `sql` and `params`                                        |
| a delete without `.where()` deletes every row      | it throws, unless you write `.allRows()`                                   |

## Schema

<!-- docs:prelude kysely -->

```ts norun
import type { Generated } from "kysely"
import { Kysely, PostgresDialect } from "kysely"
import { Pool } from "pg"

interface Database {
  users: {
    id: Generated<number>
    name: string
    email: string
    age: number | null
    active: Generated<boolean>
  }
  posts: { id: Generated<number>; userId: number; title: string }
}

const db = new Kysely<Database>({
  dialect: new PostgresDialect({
    pool: new Pool({ connectionString: process.env.DATABASE_URL }),
  }),
})
```

In sumak:

<!-- docs:use none -->
<!-- docs:prelude shop -->

```ts
import { Pool } from "pg"
import { boolean, defineSchema, integer, serial, sumak, text } from "sumak"
import { pgDriver } from "sumak/drivers/pg"
import { pgDialect } from "sumak/pg"

const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      email: text().notNull().unique(),
      age: integer(),
      active: boolean().notNull().defaultTo(true),
    },
    posts: {
      id: serial().primaryKey(),
      userId: integer().notNull().references("users", "id"),
      title: text().notNull(),
    },
  },
})

const db = sumak({
  dialect: pgDialect(),
  schema,
  driver: pgDriver(new Pool({ connectionString: process.env.DATABASE_URL })),
})
```

- A column is nullable unless you say `.notNull()`. In the interface it is the other way round: a column is not null unless its type has `null`.
- `Generated<T>` is `serial()`, or any column with `.defaultTo()`: optional on insert. `GeneratedAlways<T>` is `.generatedAlwaysAs()` or `.generatedAlwaysAsIdentity()`: not writable.
- `Selectable<T>`, `Insertable<T>` and `Updateable<T>` are `InferSelectModel`, `InferInsertModel` and `InferUpdateModel`.
- `CamelCasePlugin` is `casing: "snake_case"` in `defineSchema`: see [Column names](./schema.md#column-names).
- You do not have to write the schema by hand: `sumak introspect` reads it from the database, see [Migrations](#migrations) below.

## Select

<!-- docs:use kysely -->

```ts norun
const adults = await db
  .selectFrom("users")
  .select(["id", "name"])
  .where("age", ">=", 18)
  .where("active", "=", true)
  .orderBy("name")
  .limit(10)
  .execute()

const titles = await db
  .selectFrom("posts")
  .innerJoin("users", "users.id", "posts.userId")
  .select(["posts.title as title", "users.name as author"])
  .execute()

const some = await db
  .selectFrom("users")
  .select("id")
  .where((eb) => eb.or([eb("age", "<", 18), eb("age", "is", null)]))
  .execute()
```

In sumak. The examples end in `.toSQL()` to show the statement; `.many()` in its place runs it:

<!-- docs:use shop -->

```ts
import { or } from "sumak"

db.selectFrom("users")
  .select("id", "name")
  .where(({ users }) => users.age.gte(18))
  .where(({ users }) => users.active.eq(true))
  .orderBy("name")
  .limit(10)
  .toSQL()
// SELECT "id", "name" FROM "users" WHERE (("age" >= $1) AND ("active" = $2)) ORDER BY "name" ASC LIMIT $3
// params: [18,true,10]

db.selectFrom("posts")
  .innerJoin("users", ({ posts, users }) => users.id.eq(posts.userId))
  .select(({ posts, users }) => ({ title: posts.title, author: users.name }))
  .toSQL()
// SELECT "posts"."title" AS "title", "users"."name" AS "author" FROM "posts" INNER JOIN "users" ON ("users"."id" = "posts"."userId")

db.selectFrom("users")
  .select("id")
  .where(({ users }) => or(users.age.lt(18), users.age.isNull()))
  .toSQL()
// SELECT "id" FROM "users" WHERE (("age" < $1) OR ("age" IS NULL))
// params: [18]
```

- There is no expression builder to pass around: a column is an expression, and its operators are methods.
- `eb.fn.count()` and the other SQL functions come from the entry of the database: `import { count } from "sumak/pg"`. A function the database does not have is not exported there.
- `jsonArrayFrom` and `jsonObjectFrom` are in `sumak` itself, for every database. With `relations` in the schema, `.with({ posts: true })` writes them for you: see [Relations](./relations.md#relations).
- `$if()` and `$call()` exist in sumak too: see [Dynamic filters](./dynamic-filters.md#if--conditional-clause).

## Insert and returning

<!-- docs:use kysely -->

```ts norun
const created = await db
  .insertInto("users")
  .values({ name: "Ada", email: "ada@example.com" })
  .returning("id")
  .executeTakeFirstOrThrow()
```

In sumak, with `.one()` in the place of `.toSQL()` to run it:

<!-- docs:use shop -->

```ts
db.insertInto("users").values({ name: "Ada", email: "ada@example.com" }).returning("id").toSQL()
// INSERT INTO "users" ("name", "email") VALUES ($1, $2) RETURNING "id"
// params: ["Ada","ada@example.com"]
```

A write without `returning()` ends in `.exec()` and gives `{ affected }`, a number; Kysely's `numInsertedOrUpdatedRows`, `numUpdatedRows` and `numDeletedRows` are bigints.

## Upsert

<!-- docs:use kysely -->

```ts norun
await db
  .insertInto("users")
  .values({ name: "Ada", email: "ada@example.com" })
  .onConflict((oc) => oc.column("email").doUpdateSet((eb) => ({ name: eb.ref("excluded.name") })))
  .execute()
```

In sumak:

<!-- docs:use shop -->

```ts
db.insertInto("users")
  .values({ name: "Ada", email: "ada@example.com" })
  .onConflict(["email"])
  .doUpdate(({ excluded }) => ({ name: excluded.name }))
  .toSQL()
// INSERT INTO "users" ("name", "email") VALUES ($1, $2) ON CONFLICT ("email") DO UPDATE SET "name" = "excluded"."name"
// params: ["Ada","ada@example.com"]
```

The same call prints `ON DUPLICATE KEY UPDATE` on MySQL, where Kysely has `onDuplicateKeyUpdate()`: see [Upsert](./writing.md#on-conflict--upsert).

## Transactions

<!-- docs:use kysely -->

```ts norun
await db
  .transaction()
  .setIsolationLevel("serializable")
  .execute(async (trx) => {
    const user = await trx
      .insertInto("users")
      .values({ name: "Ada", email: "ada@example.com" })
      .returning("id")
      .executeTakeFirstOrThrow()
    await trx.insertInto("posts").values({ userId: user.id, title: "Hello" }).execute()
  })
```

In sumak:

<!-- docs:use shop -->

```ts norun
await db.transaction(
  async (trx) => {
    const user = await trx
      .insertInto("users")
      .values({ name: "Ada", email: "ada@example.com" })
      .returning("id")
      .one()
    await trx.insertInto("posts").values({ userId: user.id, title: "Hello" }).exec()
  },
  { isolation: "SERIALIZABLE" },
)
```

- `trx.transaction()` opens a savepoint. In Kysely savepoints belong to `startTransaction()`.
- `db.startTransaction()` exists in sumak too, with `commit()`, `rollback()`, `savepoint()`, `rollbackTo()` and `release()`; each is awaited as it is, without `.execute()`.
- `retry`, `timeoutMs`, `signal` and session settings are options: see [Transactions](./transactions.md#transactions).

## Migrations

This is the largest difference. A Kysely migration is a TypeScript file with an `up` function that you write:

<!-- docs:use none -->

```ts norun
import type { Kysely } from "kysely"

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema.alterTable("users").addColumn("bio", "text").execute()
}
```

In sumak you change the schema, `bio: text()` in this case, and `sumak migrate generate --name add_bio` writes the SQL file:

```sql
-- sumak:statement
ALTER TABLE "users" ADD COLUMN "bio" text;
```

| Kysely                           | sumak                                  | What it does                              |
| -------------------------------- | -------------------------------------- | ----------------------------------------- |
| `kysely migrate make <name>`     | `sumak migrate generate --name <name>` | adds a migration file                     |
| `kysely migrate latest`          | `sumak migrate up`                     | applies every file that is still to apply |
| `kysely migrate list`            | `sumak migrate status`                 | lists the files and their state           |
| `kysely migrate down`            | none                                   | undoes a migration                        |
| `new Migrator({ db, provider })` | `createMigrator(db, { files })`        | applies the files from a program          |
| `db.schema.createTable()`        | `ddl(db)` of `sumak/ddl`               | builds one DDL statement                  |

The commands of the first column are those of [kysely-ctl](https://github.com/kysely-org/kysely-ctl).

- sumak has no down migration. To undo a change, change the schema back and generate the next file.
- You can edit a generated file or write one, for example to move data: see [Headers of a file](./migration-files.md#headers-of-a-file).

<!-- docs:use shop -->

```ts norun
import { readMigrationFiles } from "sumak/cli"
import { createMigrator } from "sumak/migrate"

await createMigrator(db, { files: await readMigrationFiles("./migrations") }).up()
```

To take over a database that Kysely migrated, read its schema, make sure nothing differs, and record a first file without running it:

```bash
sumak init --dialect pg --driver pg
sumak introspect --out src/tables.ts   # then use it in src/schema.ts
sumak migrate plan --check             # exits 2 while something differs
sumak migrate baseline
```

- Kysely keeps its history in the tables `kysely_migration` and `kysely_migration_lock`. Put both in `migrate.exclude` and `introspect.exclude` of the [config](./cli.md#options-and-flags) before the second command.
- The new file exports the finished `schema` when the columns are in snake_case or the database has more than tables, such as an enum or a view. Otherwise it exports `tables`; give that to `defineSchema({ tables })`.

## Prepared statements

A compiled query of Kysely holds its values, and `executeQuery()` runs it:

<!-- docs:use kysely -->

```ts norun
const query = db.selectFrom("users").select(["id", "name"]).where("id", "=", 42).compile()

const { rows } = await db.executeQuery(query)
```

In sumak a compiled query has named places for the values, so you build it once and run it with others each time:

<!-- docs:use shop -->

```ts
import { placeholder } from "sumak"

const findUser = db
  .selectFrom("users")
  .select("id", "name")
  .where(({ users }) => users.id.eq(placeholder("id")))
  .toCompiled<{ id: number }>()

findUser({ id: 42 })
// { sql: 'SELECT "id", "name" FROM "users" WHERE ("id" = $1)', params: [42] }
```

`findUser.many({ id: 42 })` runs it. On `pg` it is sent as a named prepared statement, so the server parses it once for each connection. Inside a transaction bind the query first, with `trx.prepared(findUser)`: see [Compiled queries](./compiled-queries.md#inside-a-transaction).
