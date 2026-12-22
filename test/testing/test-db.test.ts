import Database from "better-sqlite3"
import { describe, expect, expectTypeOf, it } from "vitest"

import { TransactionClosedError, UnsupportedDriverFeatureError } from "../../src/errors.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sqliteDialect } from "../../src/sqlite.ts"
import { sumak } from "../../src/sumak.ts"
import type { Sumak, Transaction } from "../../src/sumak.ts"
import { testDb, testTransaction } from "../../src/testing.ts"
import { mockDriver } from "../helpers/driver.ts"
import { sharedPglite } from "../integration/shared-pglite.ts"

const schema = defineSchema({
  tables: {
    users: { id: serial().primaryKey(), name: text().notNull().unique() },
    posts: {
      id: serial().primaryKey(),
      title: text().notNull(),
    },
  },
}).views(({ db }) => ({ userNames: db.selectFrom("users").select("name") }))

const pglite = async () => testDb(schema, await sharedPglite())
const sqlite = () => testDb(schema, new Database(":memory:"))

describe("testDb", () => {
  it("creates the tables, keys and views of the schema in a PGlite database", async () => {
    const db = await pglite()
    expectTypeOf(db).toEqualTypeOf<Sumak<typeof schema, "pg">>()
    await db.insertInto("users").values({ name: "Ada" }).exec()
    expect(await db.selectFrom("userNames").select("name").many()).toEqual([{ name: "Ada" }])
    await expect(db.insertInto("users").values({ name: "Ada" }).exec()).rejects.toMatchObject({
      kind: "unique",
    })
  })

  it("creates them in a better-sqlite3 database", async () => {
    await using db = await sqlite()
    expectTypeOf(db).toEqualTypeOf<Sumak<typeof schema, "sqlite">>()
    await db.insertInto("users").values({ name: "Ada" }).exec()
    expect(await db.selectFrom("userNames").select("name").many()).toEqual([{ name: "Ada" }])
    await expect(db.insertInto("users").values({ name: "Ada" }).exec()).rejects.toMatchObject({
      kind: "unique",
    })
  })

  it("closes the database with the instance", async () => {
    const raw = new Database(":memory:")
    const db = await testDb(schema, raw)
    expect(raw.open).toBe(true)
    await db.close()
    expect(raw.open).toBe(false)
  })
})

describe("testTransaction on PGlite", () => {
  const names = async (db: Sumak<typeof schema, "pg">) =>
    (await db.selectFrom("users").select("name").orderBy("id").many()).map(({ name }) => name)
  const add = (db: Sumak<typeof schema, "pg">, name: string) =>
    db.insertInto("users").values({ name }).exec()

  it("undoes everything when the block ends, also what a transaction inside kept", async () => {
    const db = await pglite()
    await add(db, "Before")
    {
      await using t = await testTransaction(db)
      expectTypeOf(t.db).toEqualTypeOf<Transaction<typeof schema, "pg">>()
      await add(t.db, "Ada")
      await t.db.transaction((trx) => add(trx, "Grace"))
      expect(await names(t.db)).toEqual(["Before", "Ada", "Grace"])
    }
    expect(await names(db)).toEqual(["Before"])
  })

  it("makes a transaction inside a savepoint: one that rejects takes only its own rows", async () => {
    const db = await pglite()
    await using t = await testTransaction(db)
    await add(t.db, "Ada")
    const failed = new Error("no")
    const inner = t.db.transaction(async (trx) => {
      await add(trx, "Grace")
      throw failed
    })
    await expect(inner).rejects.toBe(failed)
    await expect(t.db.transaction((trx) => add(trx, "Ada"))).rejects.toMatchObject({
      kind: "unique",
    })
    expect(await names(t.db)).toEqual(["Ada"])
  })

  it("undoes everything when the test throws, and keeps the error of the test", async () => {
    const db = await pglite()
    const failed = new Error("the test failed")
    const test = async () => {
      await using t = await testTransaction(db)
      await add(t.db, "Ada")
      throw failed
    }
    await expect(test()).rejects.toBe(failed)
    expect(await names(db)).toEqual([])
  })

  it("undoes what a test left running", async () => {
    const db = await pglite()
    const t = await testTransaction(db)
    const left = Promise.allSettled([
      add(t.db, "Ada"),
      t.db.transaction((trx) => add(trx, "Grace")),
    ])
    await t[Symbol.asyncDispose]()
    await left
    expect(await names(db)).toEqual([])
    await expect(add(t.db, "Late")).rejects.toBeInstanceOf(TransactionClosedError)
  })

  it("rollback() undoes everything, and the end of the block does nothing more", async () => {
    const db = await pglite()
    const ran: string[] = []
    {
      await using t = await testTransaction(db)
      t.db.afterRollback(() => ran.push("rollback"))
      await add(t.db, "Ada")
      await t.db.transaction((trx) => add(trx, "Grace"))
      await t.rollback()
      expect(await names(db)).toEqual([])
      await expect(add(t.db, "Late")).rejects.toBeInstanceOf(TransactionClosedError)
      await t.rollback()
    }
    expect(ran).toEqual(["rollback"])
    expect(await names(db)).toEqual([])
  })

  it("runs afterRollback() callbacks and no afterCommit() ones", async () => {
    const db = await pglite()
    const ran: string[] = []
    const t = await testTransaction(db)
    await t.db.transaction(async (trx) => {
      trx.afterCommit(() => ran.push("commit"))
      trx.afterRollback(() => ran.push("rollback"))
    })
    expect(ran).toEqual([])
    await t[Symbol.asyncDispose]()
    expect(ran).toEqual(["rollback"])
  })
})

describe("testTransaction on better-sqlite3", () => {
  it("undoes everything when it is disposed, once", async () => {
    await using db = await sqlite()
    const t = await testTransaction(db)
    await t.db.transaction(async (trx) => {
      await trx.insertInto("users").values({ name: "Ada" }).exec()
    })
    expect(await t.db.selectFrom("users").select("name").many()).toEqual([{ name: "Ada" }])
    await t[Symbol.asyncDispose]()
    await t.rollback()
    expect(await db.selectFrom("users").select("name").many()).toEqual([])
  })

  it("closes a stream the test left open", async () => {
    await using db = await sqlite()
    const t = await testTransaction(db)
    await t.db.insertMany("users", [{ name: "Ada" }, { name: "Grace" }]).exec()
    const rows = t.db.selectFrom("users").select("name").orderBy("id").stream()
    const first = await rows[Symbol.asyncIterator]().next()
    expect(first.value).toEqual({ name: "Ada" })
    await t[Symbol.asyncDispose]()
    expect(await db.selectFrom("users").select("name").many()).toEqual([])
  })
})

it("testTransaction() is refused where a transaction cannot stay open", async () => {
  const driver = mockDriver(
    "sqlite",
    { query: async () => [], execute: async () => ({ affected: 0 }), batch: async () => [] },
    { transactions: "batch" },
  )
  const db = sumak({ dialect: sqliteDialect(), driver, schema })
  await expect(testTransaction(db)).rejects.toBeInstanceOf(UnsupportedDriverFeatureError)
})
