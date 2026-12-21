import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import type { Driver } from "../../src/driver/types.ts"
import { sumak } from "../../src/sumak.ts"
import { mockDriver } from "../helpers/driver.ts"
import { namedSchema } from "./names-fixture.ts"

const driver: Driver = mockDriver("pg", {
  connection: "single",
  query: async () => [{ created_at: "x", createdAt: "y" }],
  execute: async () => ({ affected: 0 }),
})

describe("rows of a raw statement", () => {
  it("are keyed by what the database names the column", async () => {
    const db = sumak({ dialect: pgDialect(), schema: namedSchema, driver })
    const rows = await db.raw`select created_at, "createdAt" from users`.many()
    expect(rows).toEqual([{ created_at: "x", createdAt: "y" }])
  })

  it("print their text unchanged", () => {
    const db = sumak({ dialect: pgDialect(), schema: namedSchema })
    expect(db.raw`select created_at from users`.toSQL().sql).toBe("select created_at from users")
  })
})
