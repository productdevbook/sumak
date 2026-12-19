import { describe, expect, it } from "vitest"

import { InvalidSchemaError } from "../../src/errors.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"

describe("defineSchema() refuses what cannot be mapped", () => {
  it("two keys that print one database name", () => {
    const make = () =>
      defineSchema({
        casing: "snake_case",
        tables: { users: { userName: text(), user_name: text() } },
      })
    expect(make).toThrow(InvalidSchemaError)
    expect(make).toThrow('users.userName and users.user_name both print "user_name"')
  })

  it("a key and a .name() that print one name", () => {
    expect(() =>
      defineSchema({ tables: { users: { id: serial(), other: text().name("id") } } }),
    ).toThrow('users.id and users.other both print "id"')
  })

  it("an empty .name()", () => {
    expect(() => defineSchema({ tables: { users: { id: serial().name("") } } })).toThrow(
      InvalidSchemaError,
    )
  })

  it("a .name() with a NUL character", () => {
    expect(() => defineSchema({ tables: { users: { id: serial().name("a\u0000b") } } })).toThrow(
      InvalidSchemaError,
    )
  })

  it("an unknown key of the input", () => {
    expect(() =>
      defineSchema({ tables: { users: { id: serial() } }, casng: "snake_case" } as never),
    ).toThrow('unknown key "casng"')
  })

  it("a casing that is neither snake_case nor none", () => {
    expect(() =>
      defineSchema({ casing: "camel" as never, tables: { users: { id: serial() } } }),
    ).toThrow(InvalidSchemaError)
  })

  it("a table-level constraint that names a column key the table lacks", () => {
    const table = defineTable("users", { id: serial() }, {
      constraints: { uniques: [["userName"]] },
    } as never)
    expect(() => defineSchema({ casing: "snake_case", tables: { users: table } })).toThrow(
      'a unique constraint of "users" names column "userName", which is not in "users"',
    )
  })

  it("accepts a name that differs by case only under none", () => {
    expect(() =>
      defineSchema({ tables: { users: { userName: text(), user_name: integer() } } }),
    ).not.toThrow()
  })
})
