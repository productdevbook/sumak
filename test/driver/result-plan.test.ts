import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { buildResultPlan } from "../../src/driver/result-plan.ts"
import type { Driver, Row } from "../../src/driver/types.ts"
import { ResultDecodeError } from "../../src/errors.ts"
import { bigint, boolean, integer, json, serial, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import type { SQLDialect } from "../../src/types.ts"
import { mockDriver } from "../helpers/driver.ts"

const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      active: boolean(),
      createdAt: timestamp(),
      meta: json<{ a: number }>(),
      big: bigint(),
    },
    posts: {
      id: serial().primaryKey(),
      userId: integer().notNull(),
      published: boolean(),
      postedAt: timestamp(),
    },
    tags: { id: serial().primaryKey(), label: text() },
  },
})

function driverOf(rows: Row[], dialect: SQLDialect = "sqlite"): Driver & { calls: number } {
  const driver = mockDriver(dialect, {
    calls: 0,
    async query() {
      driver.calls++
      return rows
    },
    async execute() {
      return { affected: 0 }
    },
  })
  return driver
}

const sqliteDb = (rows: Row[]) =>
  sumak({ dialect: sqliteDialect(), driver: driverOf(rows), schema })

describe("decoding the rows of a statement", () => {
  it("decodes a selected column", async () => {
    const db = sqliteDb([{ active: 1, createdAt: "2024-01-02T03:04:05.000Z" }])
    expect(await db.selectFrom("users").select("active", "createdAt").many()).toEqual([
      { active: true, createdAt: new Date("2024-01-02T03:04:05.000Z") },
    ])
  })

  it("decodes through an alias", async () => {
    const db = sqliteDb([{ c: "2024-01-02T03:04:05.000Z", flag: 0 }])
    const rows = await db
      .selectFrom("users")
      .select(({ users }) => ({ c: users.createdAt, flag: users.active }))
      .many()
    expect(rows).toEqual([{ c: new Date("2024-01-02T03:04:05.000Z"), flag: false }])
  })

  it("decodes joined columns of both tables, aliased tables too", async () => {
    const db = sqliteDb([{ active: 1, published: 0, postedAt: "1970-01-01T00:00:00.000Z" }])
    const rows = await db
      .selectFrom("users", "u")
      .innerJoin("posts", "p", ({ u, p }) => p.userId.eq(u.id))
      .select(({ u, p }) => ({ active: u.active, published: p.published, postedAt: p.postedAt }))
      .many()
    expect(rows).toEqual([{ active: true, published: false, postedAt: new Date(0) }])
  })

  it("decodes the null-extended side of an outer join and keeps null", async () => {
    const db = sqliteDb([{ published: null, postedAt: null }])
    const rows = await db
      .selectFrom("users")
      .leftJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
      .select(({ posts }) => ({ published: posts.published, postedAt: posts.postedAt }))
      .many()
    expect(rows).toEqual([{ published: null, postedAt: null }])
  })

  it("expands select * to the table's columns", async () => {
    const db = sqliteDb([{ id: 1, name: "a", active: 1, createdAt: null, meta: '{"a":1}', big: 7 }])
    expect(await db.selectFrom("users").selectAll().many()).toEqual([
      { id: 1, name: "a", active: true, createdAt: null, meta: { a: 1 }, big: 7n },
    ])
  })

  it("passes through a column it cannot resolve", async () => {
    const db = sqliteDb([{ active: 1, extra: 1, other: "2024-01-01" }])
    const rows = await db.selectFrom("users").select("active").many()
    expect(rows).toEqual([{ active: true, extra: 1, other: "2024-01-01" }])
  })

  it("gives no plan to a statement whose columns need none", () => {
    const db = sqliteDb([])
    const ast = db.selectFrom("tags").select("id", "label").build()
    expect(db.resultPlan(ast)).toBeUndefined()
  })

  it("decodes RETURNING of an INSERT", async () => {
    const db = sqliteDb([{ id: 1, active: 1 }])
    const rows = await db.insertInto("users").values({ name: "a" }).returning("id", "active").many()
    expect(rows).toEqual([{ id: 1, active: true }])
  })

  it("decodes RETURNING of the target and of every other source", async () => {
    const db = sumak({
      dialect: pgDialect(),
      driver: driverOf([{ id: 1, big: "7", copy: "8" }], "pg"),
      schema,
    })
    const source = db.selectFrom("users").select(({ users }) => ({ key: users.id, n: users.big }))
    const updated = await db
      .update("users")
      .from(source.as("s"))
      .from(db.values("v", [{ label: "x" }]))
      .set({ name: "a" })
      .where(({ users, s }) => users.id.eq(s.key))
      .returning("id", "big")
      .returning(({ s }) => ({ copy: s.n }))
      .many()
    expect(updated).toEqual([{ id: 1, big: 7n, copy: 8n }])
  })

  it("runs before the result:transform hook and result plugins", async () => {
    const db = sqliteDb([{ active: 1 }])
    const seen: unknown[] = []
    db.hook("result:transform", (rows) => {
      seen.push(...rows.map((r) => r.active))
      return rows
    })
    await db.selectFrom("users").select("active").many()
    expect(seen).toEqual([true])
  })

  it("throws a ResultDecodeError naming the column and no value", async () => {
    const db = sqliteDb([{ meta: "{nope" }])
    try {
      await db.selectFrom("users").select("meta").many()
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(ResultDecodeError)
      const decode = error as ResultDecodeError
      expect(decode.code).toBe("SUMAK_RESULT_DECODE")
      expect(decode.table).toBe("users")
      expect(decode.column).toBe("meta")
      expect(decode.codec).toBe("json")
      expect(decode.message).toBe(
        'column "users.meta" could not be decoded by the "json" codec: the text is not valid JSON',
      )
    }
  })

  it("does not decode the rows of a raw compiled query", async () => {
    const db = sqliteDb([{ active: 1 }])
    expect(await db.executeCompiled({ sql: "select active from users", params: [] })).toEqual([
      { active: 1 },
    ])
  })

  it("skips a column whose codec is the identity on the dialect", () => {
    const ast = sumak({ dialect: pgDialect(), schema })
      .selectFrom("users")
      .select("active", "meta")
      .build()
    expect(buildResultPlan(ast, schema.normalized, "pg").columns).toEqual([])
    expect(buildResultPlan(ast, schema.normalized, "sqlite").columns.map((c) => c.key)).toEqual([
      "active",
      "meta",
    ])
  })

  it("decodes the output of a subquery in FROM", async () => {
    const db = sqliteDb([{ active: 1 }])
    const inner = db.selectFrom("users").select("active")
    const rows = await db.selectFrom(inner.as("s")).select("active").many()
    expect(rows).toEqual([{ active: true }])
  })
})
