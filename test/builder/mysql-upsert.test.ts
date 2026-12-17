import { describe, expect, it } from "vitest"

import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

describe("MySQL ON DUPLICATE KEY UPDATE", () => {
  const db = sumak({
    dialect: mysqlDialect(),
    schema: defineSchema({
      tables: {
        users: {
          id: serial().primaryKey(),
          name: text().notNull(),
          age: integer(),
        },
      },
    }),
  })

  it("generates ON DUPLICATE KEY UPDATE", () => {
    const q = db
      .insertInto("users")
      .values({ name: "Alice", age: 30 })
      .onConflict(["id"])
      .doUpdate({ name: "Alice" })
      .toSQL()
    expect(q.sql).toContain("ON DUPLICATE KEY UPDATE")
    expect(q.sql).toContain("`name`")
  })

  it("generates multiple SET clauses", () => {
    const q = db
      .insertInto("users")
      .values({ name: "Alice", age: 30 })
      .onConflict(["id"])
      .doUpdate({ name: "Bob", age: 25 })
      .toSQL()
    expect(q.sql).toContain("ON DUPLICATE KEY UPDATE")
    expect(q.sql).toContain("`age`")
  })

  it("PG handles onConflict", () => {
    const pgdb = sumak({
      dialect: pgDialect(),
      schema: defineSchema({
        tables: {
          users: {
            id: serial().primaryKey(),
            name: text().notNull(),
          },
        },
      }),
    })
    const q = pgdb
      .insertInto("users")
      .values({ name: "Alice" })
      .onConflict(["id"])
      .doNothing()
      .toSQL()
    expect(q.sql).toContain("ON CONFLICT")
  })
})
