import { describe, expect, it } from "vitest"

import { placeholder } from "../../src/builder/compiled.ts"
import { TooManyRowsError } from "../../src/driver/execute.ts"
import type { Driver } from "../../src/driver/types.ts"
import type { SQLDialect } from "../../src/types.ts"
import { usersDb } from "./recording-driver.ts"

function driverOf(rows: Record<string, unknown>[] = []) {
  const sent: string[] = []
  const driver: Driver = {
    async query(sql) {
      sent.push(sql)
      return rows
    },
    async execute(sql) {
      sent.push(sql)
      return { affected: 1 }
    },
  }
  return { driver, sent }
}

const limited: Record<SQLDialect, (n: number) => RegExp> = {
  pg: (n) => new RegExp(`LIMIT ${n}$`),
  mysql: (n) => new RegExp(`LIMIT ${n}$`),
  sqlite: (n) => new RegExp(`LIMIT ${n}$`),
  mssql: (n) => new RegExp(`^SELECT TOP ${n} `),
}

describe.each(["pg", "mysql", "sqlite", "mssql"] as const)("bounded reads on %s", (dialect) => {
  it(".first() sends a limit of 1 and toSQL() is unchanged", async () => {
    const { driver, sent } = driverOf([{ id: 1 }])
    const db = usersDb(dialect, driver)
    const query = db.selectFrom("users").select("id")
    await query.first()
    expect(sent[0]).toMatch(limited[dialect](1))
    expect(query.toSQL().sql).not.toMatch(/LIMIT|TOP/)
  })

  it(".one() sends a limit of 2", async () => {
    const { driver, sent } = driverOf([{ id: 1 }])
    await usersDb(dialect, driver).selectFrom("users").select("id").one()
    expect(sent[0]).toMatch(limited[dialect](2))
  })

  it("an explicit limit is kept", async () => {
    const { driver, sent } = driverOf([{ id: 1 }])
    const query = usersDb(dialect, driver).selectFrom("users").select("id").limit(5)
    await query.first()
    await query.one()
    expect(sent[0]).toMatch(limited[dialect](5))
    expect(sent[1]).toMatch(limited[dialect](5))
  })

  it(".one() on two rows throws TooManyRowsError", async () => {
    const { driver } = driverOf([{ id: 1 }, { id: 2 }])
    const error = await usersDb(dialect, driver)
      .selectFrom("users")
      .select("id")
      .one()
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(TooManyRowsError)
    expect((error as TooManyRowsError).rowCount).toBe(2)
  })

  it("compiled queries send the same limits and keep their own SQL", async () => {
    const { driver, sent } = driverOf([{ id: 1 }])
    const db = usersDb(dialect, driver)
    const byId = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.id.eq(placeholder("id")))
      .toCompiled<{ id: number }>()
    const text = byId({ id: 1 }).sql
    await byId.first({ id: 1 })
    await byId.one({ id: 1 })
    await byId.many({ id: 1 })
    expect(sent[0]).toMatch(limited[dialect](1))
    expect(sent[1]).toMatch(limited[dialect](2))
    expect(sent[2]).toBe(text)
    expect(byId.sql).toBe(text)
    expect(text).not.toMatch(/LIMIT|TOP/)
  })

  it("db.prepared() bounds the same way", async () => {
    const { driver, sent } = driverOf([{ id: 1 }])
    const db = usersDb(dialect, driver)
    const compiled = db.prepared(db.selectFrom("users").select("id").toCompiled())
    await compiled.first({})
    expect(sent[0]).toMatch(limited[dialect](1))
  })
})

describe("what is not bounded", () => {
  it("a set operation is sent as written", async () => {
    const { driver, sent } = driverOf([{ id: 1 }])
    const db = usersDb("pg", driver)
    const query = db.selectFrom("users").select("id").union(db.selectFrom("users").select("id"))
    await query.first()
    expect(sent[0]).toBe(query.toSQL().sql)
  })

  it("a write with RETURNING is sent as written", async () => {
    const { driver, sent } = driverOf([{ id: 1 }])
    const query = usersDb("pg", driver).insertInto("users").values({ name: "Ada" }).returning("id")
    await query.one()
    expect(sent[0]).toBe(query.toSQL().sql)
  })
})
