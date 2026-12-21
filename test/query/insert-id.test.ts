import { describe, expect, expectTypeOf, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { ExecuteResult } from "../../src/driver/types.ts"
import { mysql2Driver } from "../../src/drivers/mysql2.ts"
import type { Mysql2Queryable } from "../../src/drivers/mysql2.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { mockDriver } from "../helpers/driver.ts"

const schema = defineSchema({
  tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
})

function client(ok: {
  affectedRows: number
  insertId?: number | bigint | string
}): Mysql2Queryable {
  return { query: async () => [ok, []] } as unknown as Mysql2Queryable
}

function mysqlDb(ok: { affectedRows: number; insertId?: number | bigint | string }) {
  return sumak({ dialect: mysqlDialect(), driver: mysql2Driver(client(ok)), schema })
}

describe("insertId on exec()", () => {
  it("mysql2 reports the OK packet's insertId", async () => {
    const result = await mysqlDb({ affectedRows: 1, insertId: 7 })
      .insertInto("users")
      .values({ name: "Ada" })
      .exec()
    expect(result).toEqual({ affected: 1, insertId: 7 })
  })

  it("mysql2 reports a string insertId above 2^53 as a bigint", async () => {
    const result = await mysqlDb({ affectedRows: 1, insertId: "9007199254740993" })
      .insertInto("users")
      .values({ name: "Ada" })
      .exec()
    expect(result.insertId).toBe(9007199254740993n)
  })

  it("mysql2 reports a string insertId within 2^53 as a number", async () => {
    const result = await mysqlDb({ affectedRows: 1, insertId: "12" })
      .insertInto("users")
      .values({ name: "Ada" })
      .exec()
    expect(result.insertId).toBe(12)
  })

  it("mysql2 reports the first id of a multi-row insert as the driver gives it", async () => {
    const result = await mysqlDb({ affectedRows: 3, insertId: 10 })
      .insertInto("users")
      .values([{ name: "a" }, { name: "b" }, { name: "c" }])
      .exec()
    expect(result).toEqual({ affected: 3, insertId: 10 })
  })

  it("has no insertId when the insert changed no row", async () => {
    const result = await mysqlDb({ affectedRows: 0, insertId: 0 })
      .insertInto("users")
      .values({ name: "Ada" })
      .exec()
    expect(result).toEqual({ affected: 0 })
  })

  it("has no insertId for an insert with a conflict clause", async () => {
    const result = await mysqlDb({ affectedRows: 2, insertId: 5 })
      .insertInto("users")
      .values({ name: "Ada" })
      .onConflict(["id"])
      .doUpdate({ name: "Ada" })
      .exec()
    expect(result).toEqual({ affected: 2 })
  })

  it("has no insertId for an update", async () => {
    const result = await mysqlDb({ affectedRows: 1, insertId: 5 })
      .update("users")
      .set({ name: "Ada" })
      .where(({ users }) => users.id.eq(1))
      .exec()
    expect(result).toEqual({ affected: 1 })
  })

  it("a driver that reports no insertId leaves the result as it was", async () => {
    const db = sumak({
      dialect: pgDialect(),
      driver: mockDriver("pg", {
        query: async () => [],
        execute: async () => ({ affected: 1 }),
      }),
      schema,
    })
    expect(await db.insertInto("users").values({ name: "Ada" }).exec()).toEqual({ affected: 1 })
  })
})

describe("insertId by type", () => {
  it("exists on mysql and sqlite", () => {
    const my = sumak({ dialect: mysqlDialect(), schema })
    const lite = sumak({ dialect: sqliteDialect(), schema })
    const a = my.insertInto("users").values({ name: "Ada" })
    const b = lite.insertInto("users").values({ name: "Ada" })
    expectTypeOf<Awaited<ReturnType<typeof a.exec>>>().toEqualTypeOf<ExecuteResult>()
    expectTypeOf<Awaited<ReturnType<typeof b.exec>>>().toEqualTypeOf<ExecuteResult>()
    expectTypeOf<Awaited<ReturnType<typeof a.exec>>["insertId"]>().toEqualTypeOf<
      number | bigint | undefined
    >()
  })

  it("is absent on pg and mssql", () => {
    const pg = sumak({ dialect: pgDialect(), schema })
    const ms = sumak({ dialect: mssqlDialect(), schema })
    const a = pg.insertInto("users").values({ name: "Ada" })
    const b = ms.insertInto("users").values({ name: "Ada" })
    expectTypeOf<Awaited<ReturnType<typeof a.exec>>>().toEqualTypeOf<{ affected: number }>()
    expectTypeOf<Awaited<ReturnType<typeof b.exec>>>().toEqualTypeOf<{ affected: number }>()
    expectTypeOf<Awaited<ReturnType<typeof a.exec>>>().not.toHaveProperty("insertId")
    expectTypeOf<Awaited<ReturnType<typeof b.exec>>>().not.toHaveProperty("insertId")
  })
})
