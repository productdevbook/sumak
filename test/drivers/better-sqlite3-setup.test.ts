import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import type {
  BetterSqlite3Database,
  BetterSqlite3DriverOptions,
} from "../../src/drivers/better-sqlite3.ts"
import { InvalidConfigError } from "../../src/errors.ts"
import { bigint, integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { liveSqliteDialect } from "../helpers/live-server.ts"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const Database = (await import("better-sqlite3" as any)).default as new (
  path: string,
) => BetterSqlite3Database & { close(): void }

const schema = defineSchema({
  tables: {
    authors: { id: integer().primaryKey(), name: text(), big: bigint() },
    books: { id: integer().primaryKey(), author: integer() },
  },
})

let raw: BetterSqlite3Database & { close(): void }
let prepared: string[]
let counted: BetterSqlite3Database

beforeEach(() => {
  raw = new Database(":memory:")
  raw.exec("CREATE TABLE authors (id INTEGER PRIMARY KEY, name TEXT, big INTEGER)")
  raw.exec("CREATE TABLE books (id INTEGER PRIMARY KEY, author INTEGER REFERENCES authors (id))")
  prepared = []
  counted = {
    exec: (sql) => raw.exec(sql),
    prepare(sql) {
      prepared.push(sql)
      return raw.prepare(sql)
    },
  }
})

afterEach(() => raw.close())

const open = (options?: BetterSqlite3DriverOptions) => {
  const driver = betterSqlite3Driver(counted, options)
  return { driver, db: sumak({ dialect: liveSqliteDialect(), driver, schema }) }
}
type Db = ReturnType<typeof open>["db"]
const byId = (db: Db, id: number) =>
  db
    .selectFrom("authors")
    .selectAll()
    .where(({ authors }) => authors.id.eq(id))
    .many()

describe("betterSqlite3Driver keeps prepared statements", () => {
  it("prepares the same text once, whatever its parameters", async () => {
    const { db } = open()
    await db.insertInto("authors").values({ id: 1, name: "a" }).exec()
    await db.insertInto("authors").values({ id: 2, name: "b" }).exec()
    expect((await byId(db, 1))[0]!.name).toBe("a")
    expect((await byId(db, 2))[0]!.name).toBe("b")
    expect(prepared).toHaveLength(2)
  })

  it("drops the least recently used one over the limit", async () => {
    const { driver } = open({ statementCache: 2 })
    for (const n of [1, 2, 1, 3, 1, 2]) await driver.query(`SELECT ${n} AS n`, [])
    expect(prepared).toEqual(["SELECT 1 AS n", "SELECT 2 AS n", "SELECT 3 AS n", "SELECT 2 AS n"])
  })

  it("keeps none with 0, and refuses a size that is not one", async () => {
    const { driver } = open({ statementCache: 0 })
    await driver.query("SELECT 1", [])
    await driver.query("SELECT 1", [])
    expect(prepared).toHaveLength(2)
    for (const statementCache of [-1, 1.5, Number.NaN]) {
      expect(() => open({ statementCache })).toThrow(InvalidConfigError)
    }
  })

  it("keeps reading integers as each query needs them", async () => {
    const { driver } = open()
    const sql = "SELECT 9007199254740993 AS n, 1 AS one"
    const exact = { hints: { bigint: true } } as const
    for (let i = 0; i < 2; i++) {
      expect(await driver.query(sql, [])).toEqual([{ n: 9007199254740992, one: 1 }])
      expect(await driver.query(sql, [], exact)).toEqual([{ n: 9007199254740993n, one: 1 }])
    }
    expect(prepared).toHaveLength(2)
  })

  it("follows a change of the table a kept statement reads", async () => {
    const { driver } = open()
    await driver.execute("INSERT INTO books VALUES (1, NULL)", [])
    expect(await driver.query("SELECT * FROM books", [])).toEqual([{ id: 1, author: null }])
    raw.exec("ALTER TABLE books ADD COLUMN title TEXT DEFAULT 't'")
    expect(await driver.query("SELECT * FROM books", [])).toEqual([
      { id: 1, author: null, title: "t" },
    ])
  })

  it("streams a bigint exactly, and can stream the same text again after a break", async () => {
    const { db } = open()
    for (const id of [1, 2]) {
      await db.insertInto("authors").values({ id, big: 9007199254740993n }).exec()
    }
    for (let round = 0; round < 2; round++) {
      for await (const row of db.selectFrom("authors").select("id", "big").stream()) {
        expect(row).toEqual({ id: 1, big: 9007199254740993n })
        break
      }
    }
  })
})

describe("betterSqlite3Driver runs a statement that returns no rows", () => {
  it("through query(), which gives []", async () => {
    const { driver, db } = open()
    expect(await driver.query("INSERT INTO authors (id) VALUES (1)", [])).toEqual([])
    expect(await db.selectFrom("authors").select("id").many()).toEqual([{ id: 1 }])
    const seen: unknown[] = []
    for await (const row of driver.stream!("DELETE FROM authors", [])) seen.push(row)
    expect(seen).toEqual([])
    expect(await db.selectFrom("authors").select("id").many()).toEqual([])
  })
})

describe("betterSqlite3Driver sets the connection up", () => {
  const orphan = (db: Db) => db.insertInto("books").values({ id: 1, author: 99 }).exec()

  it("enforces foreign keys, also where they were off", async () => {
    raw.exec("PRAGMA foreign_keys = OFF")
    await expect(orphan(open().db)).rejects.toMatchObject({ kind: "foreignKey" })
  })

  it("leaves them off with foreignKeys: false", async () => {
    expect(await orphan(open({ foreignKeys: false }).db)).toMatchObject({ affected: 1 })
  })

  it("runs init once, before the first statement", async () => {
    const seen: string[][] = []
    const { db } = open({
      init: async (connection) => {
        await Promise.resolve()
        seen.push([...prepared])
        connection.exec("CREATE TEMP TABLE marks (n INTEGER)")
      },
    })
    expect(seen).toEqual([])
    await Promise.all([byId(db, 1), byId(db, 2)])
    await db.transaction((trx) => byId(trx, 1))
    expect(seen).toEqual([[]])
  })

  it("fails the statement init fails for, and tries again for the next", async () => {
    let calls = 0
    const { db } = open({
      init: () => {
        if (++calls === 1) throw new Error("not yet")
      },
    })
    await expect(byId(db, 1)).rejects.toMatchObject({ cause: { message: "not yet" } })
    expect(await byId(db, 1)).toEqual([])
    expect(calls).toBe(2)
  })
})
