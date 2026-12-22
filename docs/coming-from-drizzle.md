# Coming from Drizzle

The Drizzle code on this page is type-checked against the current release candidate of `drizzle-orm` 1.0, and was compared with the declarations of 0.45. It uses PostgreSQL with `pg`. Drizzle's own documentation is at [orm.drizzle.team](https://orm.drizzle.team/docs/overview).

Both libraries describe the tables in TypeScript, infer the rows from them and print SQL that you can read. These are the differences you meet first:

| Drizzle                                         | sumak                                                                                       |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------- |
| tables are values you import and pass around    | tables are keys of one schema, and a callback gets them by name                             |
| operators are functions: `eq(users.id, 1)`      | operators are methods: `users.id.eq(1)`                                                     |
| awaiting the query runs it                      | `.many()`, `.one()`, `.first()` or `.exec()` runs it                                        |
| the dialect is in the import of the table       | the dialect is an option of `sumak()`; the schema does not name one                         |
| `and(a, undefined)` skips the missing condition | [`$if()`](./dynamic-filters.md#if--conditional-clause) adds a clause when a condition holds |
| a delete without `.where()` deletes every row   | it throws, unless you write `.allRows()`                                                    |

## Schema

<!-- docs:prelude drizzle -->

```ts norun
import { drizzle } from "drizzle-orm/node-postgres"
import { boolean, integer, pgTable, serial, text } from "drizzle-orm/pg-core"
import { Pool } from "pg"

const users = pgTable("users", {
  id: serial().primaryKey(),
  name: text().notNull(),
  email: text().notNull().unique(),
  age: integer(),
  active: boolean().notNull().default(true),
})
const posts = pgTable("posts", {
  id: serial().primaryKey(),
  userId: integer()
    .notNull()
    .references(() => users.id),
  title: text().notNull(),
})

const db = drizzle({ client: new Pool({ connectionString: process.env.DATABASE_URL }) })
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

- A column is nullable unless you say `.notNull()`, as in Drizzle.
- A column with another name in the database is `text("full_name")` in Drizzle and `text().name("full_name")` in sumak. `casing: "snake_case"` in `defineSchema` does it for every column: see [Column names](./schema.md#column-names).
- `users.$inferSelect` is `InferSelectModel` in sumak, and `users.$inferInsert` is `InferInsertModel`.
- You do not have to write the schema by hand: `sumak introspect` reads it from the database, see [Migrations](#migrations) below.

## Select

<!-- docs:use drizzle -->

```ts norun
import { and, asc, eq, gte } from "drizzle-orm"

const adults = await db
  .select({ id: users.id, name: users.name })
  .from(users)
  .where(and(gte(users.age, 18), eq(users.active, true)))
  .orderBy(asc(users.name))
  .limit(10)

const titles = await db
  .select({ title: posts.title, author: users.name })
  .from(posts)
  .innerJoin(users, eq(users.id, posts.userId))
```

In sumak. The examples end in `.toSQL()` to show the statement; `.many()` in its place runs it:

<!-- docs:use shop -->

```ts
db.selectFrom("users")
  .select("id", "name")
  .where(({ users }) => users.age.gte(18).and(users.active.eq(true)))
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
```

- `.one()` gives the row and throws when there is none or more than one. `.first()` gives the row or `null`.
- `count`, `sum` and the other SQL functions come from the entry of the database: `import { count } from "sumak/pg"`. A function the database does not have is not exported there.
- Related rows, `db.query.users.findMany({ with: { posts: true } })` in Drizzle, are `.with({ posts: true })` on a select: see [Relations](./relations.md#relations). `db.$count(posts, ...)` in a select is [`count` of a relation](./relations.md#filter-count-and-order-by-a-relation).

## Insert and returning

<!-- docs:use drizzle -->

```ts norun
const [created] = await db
  .insert(users)
  .values({ name: "Ada", email: "ada@example.com" })
  .returning({ id: users.id })
```

In sumak:

<!-- docs:use shop -->

```ts
db.insertInto("users").values({ name: "Ada", email: "ada@example.com" }).returning("id").toSQL()
// INSERT INTO "users" ("name", "email") VALUES ($1, $2) RETURNING "id"
// params: ["Ada","ada@example.com"]
```

With `.one()` in the place of `.toSQL()` the result is the row itself, not a list of one. MySQL has no `RETURNING`: there `.exec()` returns `insertId`.

## Upsert

<!-- docs:use drizzle -->

```ts norun
import { sql } from "drizzle-orm"

await db
  .insert(users)
  .values({ name: "Ada", email: "ada@example.com" })
  .onConflictDoUpdate({ target: users.email, set: { name: sql`excluded.name` } })
```

In sumak the row that was not inserted is `excluded`, with the columns of the table:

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

The same call prints `ON DUPLICATE KEY UPDATE` on MySQL, where Drizzle has `onDuplicateKeyUpdate()`: see [Upsert](./writing.md#on-conflict--upsert).

## Transactions

<!-- docs:use drizzle -->

```ts norun
await db.transaction(
  async (tx) => {
    const [user] = await tx
      .insert(users)
      .values({ name: "Ada", email: "ada@example.com" })
      .returning({ id: users.id })
    await tx.insert(posts).values({ userId: user.id, title: "Hello" })
  },
  { isolationLevel: "serializable" },
)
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

- A transaction inside a transaction is a savepoint in both.
- `tx.rollback()` throws an error in Drizzle to end the callback. In sumak throw an error of your own; it is the one that `db.transaction()` rejects with.
- `retry`, `timeoutMs`, `signal` and session settings are options: see [Transactions](./transactions.md#transactions).

## Migrations

| drizzle-kit                         | sumak                                  | What it does                                              |
| ----------------------------------- | -------------------------------------- | --------------------------------------------------------- |
| `drizzle.config.ts`                 | `sumak.config.ts`, from `sumak init`   | names the schema and the database                         |
| `drizzle-kit generate`              | `sumak migrate generate --name <name>` | writes the difference to the last snapshot as an SQL file |
| `drizzle-kit migrate`               | `sumak migrate up`                     | applies the files the database does not have              |
| `drizzle-kit push`                  | `sumak migrate push`                   | changes the database without files                        |
| `drizzle-kit pull`                  | `sumak introspect`                     | reads the database and writes the schema                  |
| `migrate(db, { migrationsFolder })` | `createMigrator(db, { files })`        | applies the files from a program                          |

```ts norun
import { readMigrationFiles } from "sumak/cli"
import { createMigrator } from "sumak/migrate"

await createMigrator(db, { files: await readMigrationFiles("./migrations") }).up()
```

To take over a database that Drizzle migrated, read its schema, make sure nothing differs, and record a first file without running it:

```bash
sumak init --dialect pg --driver pg
sumak introspect --out src/tables.ts   # then use it in src/schema.ts
sumak migrate plan --check             # exits 2 while something differs
sumak migrate baseline
```

- The new file exports the finished `schema` when the columns are in snake_case or the database has more than tables, such as an enum or a view. Otherwise it exports `tables`; give that to `defineSchema({ tables })`.
- Drizzle keeps its history in the table `__drizzle_migrations`. On PostgreSQL that is in the schema `drizzle`, which sumak does not read. On MySQL and SQLite it stands among your tables: put it in `migrate.exclude` and `introspect.exclude` of the [config](./cli.md#options-and-flags).
- Your old files stay as they are, for the record. sumak does not read them.

## Prepared statements

<!-- docs:use drizzle -->

```ts norun
import { eq, sql } from "drizzle-orm"

const findUser = db
  .select({ id: users.id, name: users.name })
  .from(users)
  .where(eq(users.id, sql.placeholder("id")))
  .prepare("find_user")

const found = await findUser.execute({ id: 42 })
```

In sumak:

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

`findUser.many({ id: 42 })` runs it. The type argument names the parameters, and you give no name for the statement: it is made from the SQL text. Inside a transaction bind the query first, with `trx.prepared(findUser)`: see [Compiled queries](./compiled-queries.md#inside-a-transaction).
