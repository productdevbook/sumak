import { describe, expect, it } from "vitest"

import { diffSchemas } from "../../src/migrate/diff.ts"
import { integer, serial, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"

const live = {
  order_items: { id: serial().primaryKey(), order_id: integer(), created_at: timestamp() },
}

const schema = (extra: Record<string, ReturnType<typeof text>> = {}) =>
  defineSchema({
    casing: "snake_case",
    tables: {
      order_items: {
        id: serial().primaryKey(),
        orderId: integer(),
        createdAt: timestamp(),
        ...extra,
      },
    },
  })

describe("diffSchemas() compares database names", () => {
  it("a live snake_case table against its camelCase keys is no step", () => {
    expect(diffSchemas(live as never, schema() as never)).toEqual([])
  })

  it("a new key is added under its database name", () => {
    const steps = diffSchemas(live as never, schema({ shippedNote: text() }) as never)
    expect(JSON.stringify(steps)).toContain('"name":"shipped_note"')
    expect(JSON.stringify(steps)).not.toContain("shippedNote")
  })

  it("a .name() is the database name", () => {
    const named = defineSchema({
      tables: {
        order_items: {
          id: serial().primaryKey(),
          orderId: integer().name("order_id"),
          created_at: timestamp(),
        },
      },
    })
    expect(diffSchemas(live as never, named as never)).toEqual([])
  })

  it("renames are keyed by database names", () => {
    const before = defineSchema({
      casing: "snake_case",
      tables: { users: { id: serial().primaryKey(), fullName: text() } },
    })
    const after = defineSchema({
      casing: "snake_case",
      tables: { users: { id: serial().primaryKey(), displayName: text() } },
    })
    const steps = diffSchemas(before, after, {
      renames: { columns: { "users.full_name": "display_name" } },
    })
    expect(JSON.stringify(steps)).toContain('"kind":"rename_column"')
    expect(JSON.stringify(steps)).toContain('"to":"display_name"')
  })

  it("a rename entry in keys throws", () => {
    const before = defineSchema({
      casing: "snake_case",
      tables: { users: { id: serial().primaryKey(), fullName: text() } },
    })
    const after = defineSchema({
      casing: "snake_case",
      tables: { users: { id: serial().primaryKey(), displayName: text() } },
    })
    expect(() =>
      diffSchemas(before, after, { renames: { columns: { "users.fullName": "displayName" } } }),
    ).toThrow()
  })
})
