import Database from "better-sqlite3"
import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import type { Driver, DriverCallOptions, QueryEvent } from "../../src/driver/types.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { softDelete } from "../../src/plugin/factories.ts"
import { integer, serial, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { mockDriver } from "../helpers/driver.ts"

const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      age: integer(),
      deleted_at: timestamp(),
    },
  },
})

interface Call {
  readonly sql: string
  readonly options: DriverCallOptions | undefined
}

function setup(config: { sqlComments?: boolean; dialect?: Dialect } = {}) {
  const calls: Call[] = []
  const events: QueryEvent[] = []
  const driver: Driver = mockDriver((config.dialect ?? pgDialect()).name, {
    connection: "single",
    async query(sql, _params, options) {
      calls.push({ sql, options })
      return [{ id: 1 }]
    },
    async execute(sql, _params, options) {
      calls.push({ sql, options })
      return { affected: 1 }
    },
    async *stream(sql, _params, options) {
      calls.push({ sql, options })
      yield { id: 1 }
    },
  })
  const db = sumak({
    dialect: (config.dialect ?? pgDialect()) as ReturnType<typeof pgDialect>,
    schema,
    driver,
    plugins: [softDelete({ tables: ["users"], mode: "convert" } as never)],
    onQuery: (event) => events.push(event),
    ...(config.sqlComments === undefined ? {} : { sqlComments: config.sqlComments }),
  })
  return { db, calls, events }
}

describe(".label()", () => {
  const { db, events } = setup()
  const statements = {
    select: () => db.selectFrom("users").select("id").label("l").many(),
    insert: () => db.insertInto("users").values({ name: "a" }).label("l").exec(),
    update: () => db.update("users").set({ name: "a" }).allRows().label("l").exec(),
    delete: () => db.deleteFrom("users").allRows().label("l").exec(),
    softDelete: () => db.softDelete("users").allRows().label("l").exec(),
    restore: () => db.restore("users").allRows().label("l").exec(),
    merge: () =>
      db
        .mergeInto("users")
        .using("users", "s", ({ users, s }) => users.id.eq(s.id))
        .whenMatched()
        .delete()
        .label("l")
        .exec(),
    raw: () => db.raw`SELECT 1`.label("l").many(),
    explain: () => db.selectFrom("users").select("id").label("l").explain().many(),
    compiled: () => db.selectFrom("users").select("id").label("l").toCompiled<{}>().many({}),
    compiledOne: () => db.selectFrom("users").select("id").label("l").toCompiled<{}>().one({}),
    prepared: () =>
      db.prepared(db.selectFrom("users").select("id").label("l").toCompiled<{}>()).first({}),
  }

  it.each(Object.keys(statements) as (keyof typeof statements)[])(
    "%s: the events carry it",
    async (name) => {
      events.length = 0
      await statements[name]()
      expect(events.map((e) => [e.phase, e.label])).toEqual([
        ["start", "l"],
        ["end", "l"],
      ])
    },
  )

  it("the run option wins, for one run", async () => {
    events.length = 0
    const query = db.selectFrom("users").select("id").label("a")
    await query.many({ label: "b" })
    await query.one({ label: "c" })
    await query.first()
    for await (const _ of query.stream({ label: "d" })) void _
    expect(events.filter((e) => e.phase === "end").map((e) => e.label)).toEqual([
      "b",
      "c",
      "a",
      "d",
    ])
  })

  it("the driver receives the label of the run", async () => {
    const { db: other, calls } = setup()
    await other.selectFrom("users").select("id").many({ label: "x" })
    await other.selectFrom("users").select("id").label("y").many()
    expect(calls.map((call) => call.options?.label)).toEqual(["x", "y"])
  })

  it("the label of a subquery or a CTE is ignored", async () => {
    events.length = 0
    const inner = db.selectFrom("users").select("id").label("inner")
    await db
      .with("c", inner)
      .selectFrom("c")
      .select("id")
      .where(({ c }) => c.id.in(inner))
      .many()
    expect(events[0]!.label).toBeUndefined()
  })

  it("does not change toSQL()", () => {
    const { db: commented } = setup({ sqlComments: true })
    const query = commented.selectFrom("users").select("id")
    expect(query.label("x").toSQL()).toEqual(query.toSQL())
  })

  it("returns a new builder", async () => {
    const query = db.selectFrom("users").select("id")
    query.label("x")
    events.length = 0
    await query.many()
    expect(events[0]!.label).toBeUndefined()
  })

  const allowed = ["a", "GET /users:id", "a-b_c.d", "x".repeat(128)]
  it.each(allowed)("accepts %j", (label) => {
    expect(() => db.selectFrom("users").label(label)).not.toThrow()
  })

  const refused = ["", "*/ DROP TABLE users; --", "a/*b", "a\nb", "a?b", "é", "$1", "x".repeat(129)]
  it.each(refused)("refuses %j everywhere", async (label) => {
    const { db: strict, calls } = setup({ sqlComments: true })
    const error = expect.objectContaining({ name: "InvalidArgumentError" })
    expect(() => strict.selectFrom("users").label(label)).toThrow(error)
    expect(() => strict.insertInto("users").label(label)).toThrow(error)
    expect(() => strict.raw`SELECT 1`.label(label)).toThrow(error)
    await expect(strict.selectFrom("users").select("id").many({ label })).rejects.toThrow(error)
    const node = { ...strict.selectFrom("users").select("id").build(), label }
    await expect(strict.executeCompiled(strict.compile(node))).rejects.toThrow(error)
    expect(calls).toEqual([])
  })
})

describe("sqlComments", () => {
  it("starts the text sent, and event.sql, with the label", async () => {
    const { db, calls, events } = setup({ sqlComments: true })
    await db.selectFrom("users").select("id").label("users.byId").many()
    const sent = '/* label=users.byId */ SELECT "id" FROM "users" WHERE ("deleted_at" IS NULL)'
    expect(calls.map((c) => c.sql)).toEqual([sent])
    expect(events.map((e) => e.sql)).toEqual([sent, sent])
  })

  it("comments a stream, a write and a raw statement, and nothing without a label", async () => {
    const { db, calls } = setup({ sqlComments: true })
    for await (const _ of db.selectFrom("users").select("id").stream({ label: "s" })) void _
    await db.update("users").set({ age: 1 }).allRows().exec({ label: "u" })
    await db.raw`SELECT 1`.many({ label: "r" })
    await db.raw`SELECT 2`.many()
    expect(calls.map((c) => c.sql.slice(0, 16))).toEqual([
      "/* label=s */ SE",
      "/* label=u */ UP",
      "/* label=r */ SE",
      "SELECT 2",
    ])
  })

  it("is off by default", async () => {
    const { db, calls } = setup()
    await db.raw`SELECT 1`.many({ label: "r" })
    expect(calls[0]!.sql).toBe("SELECT 1")
  })

  it("comments without a listener", async () => {
    const calls: string[] = []
    const db = sumak({
      dialect: pgDialect(),
      schema,
      sqlComments: true,
      driver: mockDriver("pg", {
        query: async (sql) => (calls.push(sql), []),
        execute: async () => ({ affected: 0 }),
      }),
    })
    await db.raw`SELECT 1`.label("r").many()
    expect(calls).toEqual(["/* label=r */ SELECT 1"])
  })

  it.each([
    ["mysql", mysqlDialect()],
    ["sqlite", sqliteDialect()],
    ["mssql", mssqlDialect()],
  ] as [string, Dialect][])("on %s too", async (_name, dialect) => {
    const { db, calls } = setup({ sqlComments: true, dialect })
    await db.raw`SELECT 1`.label("r").many()
    expect(calls[0]!.sql).toBe("/* label=r */ SELECT 1")
  })

  it("the error of one() keeps the text without the comment", async () => {
    const db = sumak({
      dialect: pgDialect(),
      schema,
      sqlComments: true,
      driver: mockDriver("pg", {
        query: async () => [],
        execute: async () => ({ affected: 0 }),
      }),
    })
    await expect(db.raw`SELECT 1`.label("r").one()).rejects.toMatchObject({ sql: "SELECT 1" })
  })
})

describe("the statement name follows the text sent", () => {
  const names = async (sqlComments: boolean) => {
    const { db, calls } = setup({ sqlComments })
    await db.selectFrom("users").select("id").label("a").toCompiled<{}>().many({})
    await db.selectFrom("users").select("id").label("b").toCompiled<{}>().many({})
    return calls.map((c) => c.options?.statementName)
  }

  it("without comments, two labels share one name", async () => {
    const [a, b] = await names(false)
    expect(a).toMatch(/^sumak_[0-9a-f]{12}$/)
    expect(b).toBe(a)
  })

  it("with comments, they do not", async () => {
    const [a, b] = await names(true)
    expect(a).toMatch(/^sumak_[0-9a-f]{12}$/)
    expect(b).toMatch(/^sumak_[0-9a-f]{12}$/)
    expect(b).not.toBe(a)
  })
})

describe("on SQLite", () => {
  it("a labelled statement runs, and insertId still works", async () => {
    const raw = new Database(":memory:")
    raw.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, age INTEGER, deleted_at TEXT)")
    const events: QueryEvent[] = []
    const db = sumak({
      dialect: sqliteDialect(),
      schema,
      driver: betterSqlite3Driver(raw),
      sqlComments: true,
      onQuery: (event) => events.push(event),
    })
    const label = "GET /users:id a-b_c.d"
    const added = await db.insertInto("users").values({ name: "Ada" }).label(label).exec()
    expect(added.insertId).toBe(1)
    const found = await db.selectFrom("users").select("name").label(label).many()
    expect(found).toEqual([{ name: "Ada" }])
    for (const event of events)
      expect(event.sql).toMatch(/^\/\* label=GET \/users:id a-b_c\.d \*\/ /)
    raw.close()
  })
})
