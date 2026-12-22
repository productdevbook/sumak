import { PGlite } from "@electric-sql/pglite"
import { afterAll, beforeAll, expect, test } from "vitest"

import { defineSchema, serial, text } from "../../src/index.ts"
import type { Sumak } from "../../src/index.ts"
import { testDb, testTransaction } from "../../src/testing.ts"

// The example starts here.
const schema = defineSchema({
  tables: { users: { id: serial().primaryKey(), email: text().notNull().unique() } },
})
type Db = Sumak<typeof schema, "pg">

async function signUp(db: Db, email: string): Promise<number> {
  return db.transaction(async (trx) => {
    const user = await trx.insertInto("users").values({ email }).returning("id").one()
    return user.id
  })
}

let db: Db
beforeAll(async () => {
  db = await testDb(schema, new PGlite())
}, 60_000)
afterAll(() => db.close())

test("signUp() stores the user", async () => {
  await using t = await testTransaction(db)
  const id = await signUp(t.db, "ada@example.com")
  expect(await t.db.selectFrom("users").selectAll().many()).toEqual([
    { id, email: "ada@example.com" },
  ])
})

test("no test sees the rows of another", async () => {
  await using t = await testTransaction(db)
  await signUp(t.db, "ada@example.com")
  expect(await t.db.selectFrom("users").select("email").many()).toHaveLength(1)
})
