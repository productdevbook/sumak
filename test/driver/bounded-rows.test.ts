import { describe, expect, it } from "vitest"

import { placeholder } from "../../src/builder/compiled.ts"
import { TooManyRowsError } from "../../src/driver/execute.ts"
import type { Driver } from "../../src/driver/types.ts"
import { multiTenant } from "../../src/plugin/factories.ts"
import type { SQLDialect } from "../../src/types.ts"
import { mockDriver } from "../helpers/driver.ts"
import { usersDb } from "./recording-driver.ts"

function driverOf(rows: Record<string, unknown>[] = []) {
  const sent: string[] = []
  const params: (readonly unknown[])[] = []
  const driver: Driver = mockDriver("pg", {
    async query(sql, bound) {
      sent.push(sql)
      params.push(bound)
      return rows
    },
    async execute(sql) {
      sent.push(sql)
      return { affected: 1 }
    },
  })
  return { driver, sent, params }
}

const limited: Record<SQLDialect, RegExp> = {
  pg: /LIMIT \$\d$/,
  mysql: /LIMIT \?$/,
  sqlite: /LIMIT \?$/,
  mssql: /^SELECT TOP \(@p0\) /,
}

describe.each(["pg", "mysql", "sqlite", "mssql"] as const)("bounded reads on %s", (dialect) => {
  it(".first() sends a limit of 1 and toSQL() is unchanged", async () => {
    const { driver, sent, params } = driverOf([{ id: 1 }])
    const db = usersDb(dialect, driver)
    const query = db.selectFrom("users").select("id")
    await query.first()
    expect(sent[0]).toMatch(limited[dialect])
    expect(params[0]).toEqual([1])
    expect(query.toSQL().sql).not.toMatch(/LIMIT|TOP/)
  })

  it(".one() sends a limit of 2", async () => {
    const { driver, sent, params } = driverOf([{ id: 1 }])
    await usersDb(dialect, driver).selectFrom("users").select("id").one()
    expect(sent[0]).toMatch(limited[dialect])
    expect(params[0]).toEqual([2])
  })

  it("an explicit limit is kept", async () => {
    const { driver, sent, params } = driverOf([{ id: 1 }])
    const query = usersDb(dialect, driver).selectFrom("users").select("id").limit(5)
    await query.first()
    await query.one()
    expect(sent[0]).toMatch(limited[dialect])
    expect(sent[1]).toMatch(limited[dialect])
    expect(params).toEqual([[5], [5]])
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
    const { driver, sent, params } = driverOf([{ id: 1 }])
    const db = usersDb(dialect, driver)
    const byId = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.id.eq(placeholder("id")))
      .toCompiled<{ id: number }>()
    const text = byId({ id: 7 }).sql
    await byId.first({ id: 7 })
    await byId.one({ id: 7 })
    await byId.many({ id: 7 })
    expect(sent[0]).toMatch(limited[dialect])
    expect(sent[1]).toMatch(limited[dialect])
    expect(params).toEqual(dialect === "mssql" ? [[1, 7], [2, 7], [7]] : [[7, 1], [7, 2], [7]])
    expect(sent[2]).toBe(text)
    expect(byId.sql).toBe(text)
    expect(text).not.toMatch(/LIMIT|TOP/)
  })

  it("db.prepared() bounds the same way", async () => {
    const { driver, sent } = driverOf([{ id: 1 }])
    const db = usersDb(dialect, driver)
    const compiled = db.prepared(db.selectFrom("users").select("id").toCompiled())
    await compiled.first({})
    expect(sent[0]).toMatch(limited[dialect])
  })
})

describe("a stored query", () => {
  it("sends the same node for every .first() and every .one(), so its plan is built once", async () => {
    const { driver, sent } = driverOf([{ id: 1 }])
    const db = usersDb("pg", driver)
    const planned: unknown[] = []
    const plan = db.resultPlan.bind(db)
    db.resultPlan = (node) => {
      planned.push(node)
      return plan(node)
    }
    const query = db.selectFrom("users").select("id")
    await query.first()
    await query.first()
    await query.one()
    await query.one()
    const [first, again, one, oneAgain] = planned
    expect(again).toBe(first)
    expect(oneAgain).toBe(one)
    expect(one).not.toBe(first)
    expect(sent[1]).toBe(sent[0])

    await query.where(({ users }) => users.id.eq(1)).first()
    expect(planned[4]).not.toBe(first)
    expect(sent[4]).toContain("WHERE")
  })

  it("runs a hook registered after its first call", async () => {
    const { driver, sent } = driverOf([{ id: 1 }])
    const db = usersDb("pg", driver)
    const query = db.selectFrom("users").select("id")
    await query.first()
    const off = db.hook("select:before", ({ node }) => ({ ...node, distinct: true }))
    await query.first()
    off()
    await query.first()
    expect(sent).toEqual([
      'SELECT "id" FROM "users" LIMIT $1',
      'SELECT DISTINCT "id" FROM "users" LIMIT $1',
      'SELECT "id" FROM "users" LIMIT $1',
    ])
  })

  it("asks a plugin for its value at every call", async () => {
    const { driver, sent, params } = driverOf([{ id: 1 }])
    let tenant = 1
    const db = usersDb("pg", driver).use(
      multiTenant({ tables: ["users"], column: "id", tenantId: () => tenant++ }),
    )
    const query = db.selectFrom("users").select("id")
    await query.first()
    await query.first()
    await query.one()
    expect(sent[0]).toBe('SELECT "id" FROM "users" WHERE ("id" = $1) LIMIT $2')
    expect(params).toEqual([
      [1, 1],
      [2, 1],
      [3, 2],
    ])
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
