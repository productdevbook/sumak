import { describe, expect, it } from "vitest"

import { date, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { dialects } from "../query/fixture.ts"

const schema = defineSchema({
  tables: { users: { id: serial().primaryKey(), name: text().notNull(), day: date() } },
})

describe("withSchema and the codec of a compared column", () => {
  it.each(["pg", "mysql", "sqlite", "mssql"] as const)(
    "binds a Date compared with a date() column as a day on %s",
    (name) => {
      const db = sumak({ dialect: dialects[name], schema }).withSchema("app")
      const compiled = db
        .selectFrom("users")
        .select("id")
        .where(({ users }) => users.day.eq(new Date(0) as unknown as string))
        .toSQL()
      expect(compiled.params).toEqual(["1970-01-01"])
    },
  )

  it.each(["pg", "mysql", "sqlite", "mssql"] as const)(
    "binds the same day without the plugin on %s",
    (name) => {
      const compiled = sumak({ dialect: dialects[name], schema })
        .selectFrom("users")
        .select("id")
        .where(({ users }) => users.day.eq(new Date(0) as unknown as string))
        .toSQL()
      expect(compiled.params).toEqual(["1970-01-01"])
    },
  )

  it("binds a Date written to a date() column through withSchema", () => {
    const compiled = sumak({ dialect: dialects.pg, schema })
      .withSchema("app")
      .insertInto("users")
      .values({ name: "a", day: new Date(0) as unknown as string })
      .toSQL()
    expect(compiled.params).toEqual(["a", "1970-01-01"])
  })
})
