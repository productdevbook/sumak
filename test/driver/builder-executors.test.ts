import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import type { Driver } from "../../src/driver/types.ts"
import { softDelete } from "../../src/plugin/factories.ts"
import { integer, serial, text, timestamptz } from "../../src/schema/column.ts"
import { sumak } from "../../src/sumak.ts"

function fakeDriver(rows: Record<string, unknown>[] = []) {
  const calls: { kind: "query" | "execute"; sql: string; params: readonly unknown[] }[] = []
  const driver: Driver = {
    async query(sql, params) {
      calls.push({ kind: "query", sql, params })
      return rows
    },
    async execute(sql, params) {
      calls.push({ kind: "execute", sql, params })
      return { affected: 3 }
    },
  }
  return { driver, calls }
}

const tables = {
  users: {
    id: serial().primaryKey(),
    name: text().notNull(),
    age: integer(),
    deleted_at: timestamptz(),
  },
}

function makeDb(rows: Record<string, unknown>[] = []) {
  const { driver, calls } = fakeDriver(rows)
  const db = sumak({
    dialect: pgDialect(),
    plugins: [softDelete({ tables: ["users"] })],
    tables,
    driver,
  })
  return { db, calls }
}

describe("builders that start from a db method keep the executor", () => {
  it("selectCount().one() runs on the driver", async () => {
    const { db, calls } = makeDb([{ count: 4 }])
    const row = await db.selectCount("users").one()
    expect(row).toEqual({ count: 4 })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.sql).toBe(db.selectCount("users").toSQL().sql)
  })

  it("selectFromSubquery().many() runs on the driver", async () => {
    const { db, calls } = makeDb([{ id: 1 }])
    const rows = await db.selectFromSubquery(db.selectFrom("users").select("id"), "u").many()
    expect(rows).toEqual([{ id: 1 }])
    expect(calls).toHaveLength(1)
  })

  it("selectFromGraph().many() runs on the driver", async () => {
    const { db, calls } = makeDb([{ follower: "a" }])
    const g = db.graphTable("social").match`(p:Person)-[:FOLLOWS]->(f:Person)`
      .columns({ follower: "p.name" })
      .as("g")
    const rows = await db.selectFromGraph(g).select("follower").many()
    expect(rows).toEqual([{ follower: "a" }])
    expect(calls).toHaveLength(1)
  })

  it("softDelete().exec() runs the UPDATE on the driver", async () => {
    const { db, calls } = makeDb()
    const result = await db
      .softDelete("users")
      .where(({ id }) => id.eq(1))
      .exec()
    expect(result).toEqual({ affected: 3 })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.kind).toBe("execute")
    expect(calls[0]!.sql).toMatch(/^UPDATE "users" SET "deleted_at" = CURRENT_TIMESTAMP WHERE/)
  })

  it("softDelete().returning().many() returns the RETURNING rows", async () => {
    const { db, calls } = makeDb([{ id: 1 }])
    const rows = await db
      .softDelete("users")
      .where(({ id }) => id.eq(1))
      .returning("id")
      .many()
    expect(rows).toEqual([{ id: 1 }])
    expect(calls[0]!.sql).toContain('RETURNING "id"')
  })

  it("restore().exec() runs the UPDATE on the driver", async () => {
    const { db, calls } = makeDb()
    await db
      .restore("users")
      .where(({ id }) => id.eq(1))
      .exec()
    expect(calls).toHaveLength(1)
    expect(calls[0]!.sql).toMatch(/^UPDATE "users" SET "deleted_at" = NULL WHERE/)
  })

  it("without a driver they still throw", async () => {
    const db = sumak({
      dialect: pgDialect(),
      plugins: [softDelete({ tables: ["users"] })],
      tables,
    })
    await expect(db.selectCount("users").one()).rejects.toThrow(/driver/i)
    await expect(db.softDelete("users").exec()).rejects.toThrow(/driver/i)
  })
})
