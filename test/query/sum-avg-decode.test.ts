import { describe, expect, expectTypeOf, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { ResultDecodeError } from "../../src/errors.ts"
import type { Expression } from "../../src/query/expression.ts"
import { abs, avg, case_, sqlFn, sum } from "../../src/query/functions.ts"
import { bigint, doublePrecision, integer, numeric, real, serial } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { mockDriver } from "../helpers/driver.ts"

const schema = defineSchema({
  tables: {
    t: {
      id: serial().primaryKey(),
      n: integer(),
      big: bigint(),
      bigNumber: bigint({ mode: "number" }),
      money: numeric(10, 2),
      any: numeric(),
      moneyNumber: numeric({ mode: "number" }),
      r: real(),
      d: doublePrecision(),
    },
  },
})

const dialects = {
  pg: pgDialect(),
  mysql: mysqlDialect(),
  sqlite: sqliteDialect(),
  mssql: mssqlDialect(),
}
type Name = keyof typeof dialects

function connect(dialect: Name, value: unknown) {
  const driver = mockDriver(dialect, {
    query: async () => [{ x: value }],
    execute: async () => ({ affected: 0 }),
  })
  return sumak({ dialect: dialects[dialect], driver, schema })
}

async function read(
  dialect: Name,
  value: unknown,
  build: (t: any) => Expression<any>,
): Promise<unknown> {
  const query = connect(dialect, value)
    .selectFrom("t")
    .select(({ t }) => ({ x: build(t) }))
  return (await query.one()).x
}

const OVER = "9007199254740993"

describe("sum() follows the mode of its column", () => {
  it("in the row type", () => {
    const query = connect("pg", null)
      .selectFrom("t")
      .select(({ t }) => ({
        n: sum(t.n),
        big: sum(t.big),
        bigNumber: sum(t.bigNumber),
        money: sum(t.money),
        moneyNumber: sum(t.moneyNumber),
        over: sum(t.big).over({}),
        bigAvg: avg(t.big),
        moneyAvg: avg(t.money),
        moneyNumberAvg: avg(t.moneyNumber),
      }))
    expectTypeOf(query.many()).resolves.toEqualTypeOf<
      {
        n: number | null
        big: bigint | null
        bigNumber: number | null
        money: string | null
        moneyNumber: number | null
        over: bigint | null
        bigAvg: number | null
        moneyAvg: string | null
        moneyNumberAvg: number | null
      }[]
    >()
  })

  it("a bigint column gives a bigint, exact beyond 2^53", async () => {
    expect(await read("pg", OVER, (t) => sum(t.big))).toBe(9007199254740993n)
    expect(await read("mysql", OVER, (t) => sum(t.big, { distinct: true }))).toBe(9007199254740993n)
    expect(await read("sqlite", 9007199254740993n, (t) => sum(t.big))).toBe(9007199254740993n)
    expect(await read("mssql", "12", (t) => sum(t.big).over({}))).toBe(12n)
  })

  it("a numeric column gives a string with its scale", async () => {
    expect(await read("pg", "12345678901234567.10", (t) => sum(t.money))).toBe(
      "12345678901234567.10",
    )
    expect(await read("mssql", 31, (t) => sum(t.money))).toBe("31.00")
    expect(await read("sqlite", 0.1 + 0.2, (t) => sum(t.money))).toBe("0.30")
    await expect(read("sqlite", 12345678901234568, (t) => sum(t.money))).rejects.toThrow(
      ResultDecodeError,
    )
  })

  it("a numeric column without a scale has no digits of the double", async () => {
    for (const dialect of ["sqlite", "mssql"] as const) {
      expect(await read(dialect, 0.1 + 0.2, (t) => sum(t.any))).toBe("0.3")
      expect(await read(dialect, 31, (t) => sum(t.any))).toBe("31")
    }
    expect(await read("pg", "12345678901234567.123", (t) => sum(t.any))).toBe(
      "12345678901234567.123",
    )
    await expect(read("sqlite", 12345678901234568, (t) => sum(t.any))).rejects.toThrow(
      ResultDecodeError,
    )
  })

  it("a CASE of a bigint value and a bigint column gives a bigint", async () => {
    const build = (t: any) => sum(case_().when(t.n.eq(1), 0n).else_(t.big).end())
    expect(await read("pg", OVER, build)).toBe(9007199254740993n)
    expect(await read("pg", "5", (t) => sum(case_().when(t.n.eq(1), 5n).end()))).toBe(5n)
  })

  it("asks SQLite for exact integers", () => {
    const db = connect("sqlite", null)
    const plan = (build: (t: any) => Expression<any>) =>
      db.resultPlan(
        db
          .selectFrom("t")
          .select(({ t }) => ({ x: build(t) }))
          .build(),
      )
    expect(plan((t) => sum(t.big))?.bigint).toBe(true)
    expect(plan((t) => sum(t.n))?.bigint).toBe(false)
  })
})

describe("a sum that is a number is exact or throws", () => {
  it.each([
    ["integer", (t: any) => sum(t.n)],
    ["bigint with mode number", (t: any) => sum(t.bigNumber)],
    ["numeric with mode number", (t: any) => sum(t.moneyNumber)],
    ["an expression", (t: any) => sum(t.n.add(1))],
    ["a function", (t: any) => sum(abs(t.moneyNumber))],
  ] as const)("%s", async (_name, build) => {
    expect(await read("pg", "12", build)).toBe(12)
    expect(await read("pg", null, build)).toBe(null)
    await expect(read("pg", OVER, build)).rejects.toThrow(ResultDecodeError)
    await expect(read("mysql", `-${OVER}`, build)).rejects.toThrow(ResultDecodeError)
  })

  it.each([
    ["integer", (t: any) => sum(t.n)],
    ["numeric with mode number", (t: any) => sum(t.moneyNumber)],
    ["integers added", (t: any) => sum(t.n.add(1))],
  ] as const)("%s, where the client already rounded it", async (_name, build) => {
    await expect(read("sqlite", 9007199254740992, build)).rejects.toThrow(ResultDecodeError)
  })

  it("a sum of doubles may be larger", async () => {
    expect(await read("pg", 1e300, (t) => sum(t.d))).toBe(1e300)
    expect(await read("sqlite", 1e20, (t) => sum(t.r))).toBe(1e20)
  })

  it("a call by name is a number as before", async () => {
    expect(await read("pg", "12", (t) => sqlFn<number>("SUM", t.big))).toBe(12)
  })
})

describe("avg()", () => {
  it("of whole numbers is a rounded number, also for a bigint column", async () => {
    expect(await read("pg", "1.6666666666666667", (t) => avg(t.n))).toBe(1.6666666666666667)
    expect(await read("mysql", "1.5000", (t) => avg(t.big))).toBe(1.5)
    expect(await read("pg", "9007199254740993.5000", (t) => avg(t.bigNumber))).toBe(
      9007199254740994,
    )
  })

  it("of a numeric column is a string", async () => {
    expect(await read("pg", "15.5000000000000000", (t) => avg(t.money))).toBe("15.5000000000000000")
    expect(await read("sqlite", 10 / 3, (t) => avg(t.money))).toBe("3.3333333333333335")
    expect(await read("mssql", 1e-7, (t) => avg(t.money))).toBe("0.0000001")
    expect(await read("mssql", 1.5, (t) => avg(t.moneyNumber))).toBe(1.5)
  })
})
