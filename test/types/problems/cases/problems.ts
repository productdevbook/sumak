import { integer, serial } from "../../../../src/schema/column.ts"
import { defineSchema } from "../../../../src/schema/define-schema.ts"
import { defineTable } from "../../../../src/schema/table.ts"
import { mysql, pg } from "./schema.ts"

const joined = pg
  .selectFrom("users")
  .innerJoin("posts", ({ users, posts }) => users.id.eq(posts.userId))

// problem: ambiguous column
// @ts-expect-error
joined.select("id")

// problem: alias already in the query
// @ts-expect-error
pg.selectFrom("users").innerJoin("users", ({ users }) => users.id.eq(1))

// problem: selectAll() of two tables with one name
// @ts-expect-error
joined.selectAll()

// problem: set operation columns
// @ts-expect-error
pg.selectFrom("users").select("id").union(pg.selectFrom("users").select("name"))

const seed = pg.selectFrom("users").select(({ users }) => ({ n: users.id }))

// problem: recursive step columns
// @ts-expect-error
pg.withRecursive("nums", seed, (s) => s.selectFrom("nums").select(({ nums }) => ({ m: nums.n })))

// problem: many() without returning
// @ts-expect-error
void pg.insertInto("users").values({ name: "a" }).many()

// problem: gate
// @ts-expect-error
void mysql.insertInto("users").values({ name: "a" }).returning("id")

// problem: doUpdate without a target
// @ts-expect-error
void pg.insertInto("users").values({ name: "a" }).onConflict().doUpdate({ name: "b" })

// problem: update join without from
// @ts-expect-error
void pg.update("users").innerJoin("posts", ({ users, posts }) => users.id.eq(posts.userId))

// problem: insert without a required column
// @ts-expect-error
void pg.insertMany("users", [{ age: 1 }])

// problem: insert select with an extra column
// @ts-expect-error
void pg.insertInto("users").fromSelect(["name"], pg.selectFrom("users").select("name", "age"))

// problem: insert select without a required column
// @ts-expect-error
void pg.insertInto("users").fromSelect(["id"], pg.selectFrom("users").select("id"))

// problem: unknown column in a table option
// @ts-expect-error
defineTable("t", { a: integer() }, { constraints: { primaryKey: ["nope"] } })

const dangling = { t: { id: serial().primaryKey(), o: integer().references("nope", "id") } }

// problem: reference to a missing table
// @ts-expect-error
defineSchema({ tables: dangling })
