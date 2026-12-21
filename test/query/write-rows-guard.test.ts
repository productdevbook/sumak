import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import type { Driver } from "../../src/driver/types.ts"
import { SumakError } from "../../src/errors.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { mockDriver } from "../helpers/driver.ts"

const schema = defineSchema({
  tables: { users: { id: serial().primaryKey(), name: text().notNull(), age: integer() } },
})

function make() {
  const calls: string[] = []
  const driver: Driver = mockDriver("pg", {
    async query(sql) {
      calls.push(sql)
      return [{ id: 1, name: "a" }]
    },
    async execute(sql) {
      calls.push(sql)
      return { affected: 1 }
    },
  })
  return { db: sumak({ dialect: pgDialect(), schema, driver }), calls }
}

type Loose = { many(): Promise<unknown>; one(): Promise<unknown>; first(): Promise<unknown> }

describe("a write without RETURNING has no rows", () => {
  it.each([
    ["INSERT", (db: ReturnType<typeof make>["db"]) => db.insertInto("users").values({ name: "a" })],
    [
      "UPDATE",
      (db: ReturnType<typeof make>["db"]) => db.update("users").set({ name: "b" }).allRows(),
    ],
    ["DELETE", (db: ReturnType<typeof make>["db"]) => db.deleteFrom("users").allRows()],
  ] as const)("%s: many, one and first throw before touching the driver", async (kind, build) => {
    const { db, calls } = make()
    const query = build(db) as unknown as Loose
    for (const method of ["many", "one", "first"] as const) {
      const failure = await query[method]().catch((e: unknown) => e)
      expect(failure).toBeInstanceOf(SumakError)
      expect((failure as Error).message).toBe(`${kind} without RETURNING has no rows; use .exec()`)
    }
    expect(calls).toEqual([])
  })

  it("exec still runs, and returning restores many, one and first", async () => {
    const { db, calls } = make()
    expect(await db.insertInto("users").values({ name: "a" }).exec()).toEqual({ affected: 1 })
    const returning = db.insertInto("users").values({ name: "a" }).returning("id", "name")
    expect(await returning.many()).toEqual([{ id: 1, name: "a" }])
    expect(await returning.one()).toEqual({ id: 1, name: "a" })
    expect(await returning.first()).toEqual({ id: 1, name: "a" })
    expect(calls).toHaveLength(4)
  })
})
