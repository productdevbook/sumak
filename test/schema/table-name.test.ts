import { describe, expect, it } from "vitest"

import { InvalidSchemaError } from "../../src/errors.ts"
import { serial } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"

describe("a table's name is its key", () => {
  it("defineTable() under another key throws", () => {
    const make = () =>
      defineSchema({
        tables: { items: defineTable("order_items", { id: serial().primaryKey() }) },
      })
    expect(make).toThrow(InvalidSchemaError)
    expect(make).toThrow(
      'defineTable("order_items") is stored under the key "items"; the key is the table\'s name',
    )
  })

  it("defineTable() under its own name is accepted", () => {
    expect(() =>
      defineSchema({ tables: { items: defineTable("items", { id: serial().primaryKey() }) } }),
    ).not.toThrow()
  })
})
