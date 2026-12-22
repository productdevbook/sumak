import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mssqlDriver } from "../../src/drivers/mssql.ts"
import type { MssqlRequest, MssqlTypes } from "../../src/drivers/mssql.ts"
import { bigint, bytea, numeric, serial, timestamp, varchar } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const types: MssqlTypes = {
  VarChar: (length) => ["VarChar", length],
  NVarChar: (length) => ["NVarChar", length],
  Char: (length) => ["Char", length],
  NChar: (length) => ["NChar", length],
  Decimal: (precision, scale) => ["Decimal", precision, scale],
  DateTime2: "DateTime2",
  BigInt: "BigInt",
}

function mockPool(config?: unknown) {
  const inputs: unknown[][] = []
  const request = () => {
    const req = {
      input(...args: unknown[]) {
        inputs.push(args)
        return req
      },
      async query() {
        return { recordset: [], rowsAffected: [1] }
      },
    }
    return req
  }
  return { inputs, request, transaction: () => ({}) as never, config }
}

const schema = defineSchema({
  tables: {
    items: {
      id: serial().primaryKey(),
      name: varchar(40),
      at: timestamp(),
      count: bigint(),
      price: numeric(10, 2),
      wide: numeric(20, 2),
    },
  },
})

const dbOver = (pool: ReturnType<typeof mockPool>, withTypes = true) =>
  sumak({
    dialect: mssqlDialect(),
    driver: mssqlDriver(pool, withTypes ? { types } : {}),
    schema,
  })

describe("mssqlDriver typed parameters", () => {
  it("binds a varchar column predicate as VarChar(40)", async () => {
    const pool = mockPool()
    await dbOver(pool)
      .selectFrom("items")
      .select("id")
      .where(({ items }) => items.name.eq("ada"))
      .many()
    expect(pool.inputs).toEqual([["p0", ["VarChar", 40], "ada"]])
  })

  it("binds a value VarChar cannot hold as NVarChar", async () => {
    const pool = mockPool()
    await dbOver(pool)
      .selectFrom("items")
      .select("id")
      .where(({ items }) => items.name.eq("şükrü"))
      .many()
    expect(pool.inputs).toEqual([["p0", ["NVarChar", 40], "şükrü"]])
  })

  it("binds a datetime2 value as DateTime2 with the milliseconds kept", async () => {
    const pool = mockPool()
    await dbOver(pool)
      .selectFrom("items")
      .select("id")
      .where(({ items }) => items.at.gt(new Date("2024-03-10T12:34:56.789Z")))
      .many()
    expect(pool.inputs).toEqual([["p0", "DateTime2", new Date("2024-03-10T12:34:56.789Z")]])
  })

  it("binds bigint and decimal columns as BigInt and Decimal(p,s)", async () => {
    const pool = mockPool()
    await dbOver(pool)
      .selectFrom("items")
      .select("id")
      .where(({ items }) => items.count.eq(9007199254740993n).and(items.price.eq("12.50")))
      .many()
    expect(pool.inputs).toEqual([
      ["p0", "BigInt", "9007199254740993"],
      ["p1", ["Decimal", 10, 2], "12.50"],
    ])
  })

  it("leaves a numeric of more than 15 digits untyped so no digit is lost", async () => {
    const pool = mockPool()
    await dbOver(pool)
      .selectFrom("items")
      .select("id")
      .where(({ items }) => items.wide.eq("123456789012345678.50"))
      .many()
    expect(pool.inputs).toEqual([["p0", "123456789012345678.50"]])
  })

  it("leaves a value its column type would cut or round untyped", async () => {
    const pool = mockPool()
    const long = "a".repeat(41)
    await dbOver(pool)
      .selectFrom("items")
      .select("id")
      .where(({ items }) => items.name.eq(long).or(items.price.gt("12.345")))
      .where(({ items }) => items.price.lt("123456789.5").or(items.price.eq("00012.3400")))
      .many()
    expect(pool.inputs).toEqual([
      ["p0", long],
      ["p1", "12.345"],
      ["p2", "123456789.5"],
      ["p3", ["Decimal", 10, 2], "00012.3400"],
    ])
  })

  it("types the values of an INSERT through execute()", async () => {
    const pool = mockPool()
    await dbOver(pool)
      .insertInto("items")
      .values({ name: "ada", at: new Date(5), count: 1n })
      .exec()
    expect(pool.inputs.map((i) => i[1])).toEqual([["VarChar", 40], "DateTime2", "BigInt"])
  })

  it("binds every parameter untyped when no types are given", async () => {
    const pool = mockPool()
    await dbOver(pool, false)
      .selectFrom("items")
      .select("id")
      .where(({ items }) => items.name.eq("ada"))
      .many()
    expect(pool.inputs).toEqual([["p0", "ada"]])
  })

  it("does not type a datetime2 when the pool reads dates in local time", async () => {
    const pool = mockPool({ options: { useUTC: false } })
    await dbOver(pool)
      .selectFrom("items")
      .select("id")
      .where(({ items }) => items.at.gt(new Date(0)))
      .many()
    expect(pool.inputs).toEqual([["p0", "1970-01-01T00:00:00.000"]])
  })

  it("wraps a Uint8Array in a Buffer, which the package would send as NVarChar otherwise", async () => {
    const pool = mockPool()
    const bytes = new Uint8Array([1, 2, 3])
    await mssqlDriver(pool).execute("INSERT INTO t VALUES (@p0)", [bytes])
    const bound = pool.inputs[0]![1] as Uint8Array
    expect(bound.constructor.name).toBe("Buffer")
    expect([...bound]).toEqual([1, 2, 3])
  })

  it.each([true, false])(
    "binds a NULL for a varbinary column as bytes, types: %s",
    async (typed) => {
      const files = defineSchema({ tables: { files: { id: serial().primaryKey(), raw: bytea() } } })
      const parameters: Record<string, { value: unknown }> = {}
      const given: unknown[] = []
      const request: MssqlRequest = {
        parameters,
        input(name: string, value: unknown) {
          given.push(value)
          parameters[name] = { value }
          return request
        },
        query: async () => ({ recordset: [], rowsAffected: [1] }),
      }
      const pool = { request: () => request, transaction: () => ({}) as never }
      const driver = mssqlDriver(pool, typed ? { types } : {})
      await sumak({ dialect: mssqlDialect(), driver, schema: files })
        .insertInto("files")
        .values({ raw: null })
        .exec()
      // The package takes the type from what input() gets: varbinary for a Buffer.
      expect((given[0] as Uint8Array).constructor.name).toBe("Buffer")
      expect(parameters.p0).toEqual({ value: null })
    },
  )

  it("binds an untyped Date as DateTime2 when types are given", async () => {
    const pool = mockPool()
    const when = new Date(1234)
    await mssqlDriver(pool, { types }).execute("INSERT INTO t VALUES (@p0)", [when])
    expect(pool.inputs).toEqual([["p0", "DateTime2", when]])
  })
})
