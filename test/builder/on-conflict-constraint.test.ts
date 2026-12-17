import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const db = sumak({
  dialect: pgDialect(),
  schema: defineSchema({
    tables: {
      users: {
        id: serial().primaryKey(),
        name: text().notNull(),
        email: text().notNull(),
      },
    },
  }),
})

describe("ON CONFLICT ON CONSTRAINT", () => {
  it("DO NOTHING with constraint name", () => {
    const q = db
      .insertInto("users")
      .values({ name: "Alice", email: "a@b.com" })
      .onConflict({ constraint: "users_email_key" })
      .doNothing()
      .toSQL()
    expect(q.sql).toContain("ON CONFLICT ON CONSTRAINT")
    expect(q.sql).toContain('"users_email_key"')
    expect(q.sql).toContain("DO NOTHING")
  })

  it("DO UPDATE with constraint name", () => {
    const q = db
      .insertInto("users")
      .values({ name: "Alice", email: "a@b.com" })
      .onConflict({ constraint: "users_email_key" })
      .doUpdate({ name: "Alice Updated" })
      .toSQL()
    expect(q.sql).toContain("ON CONFLICT ON CONSTRAINT")
    expect(q.sql).toContain("DO UPDATE SET")
  })

  it("column-based ON CONFLICT still works", () => {
    const q = db
      .insertInto("users")
      .values({ name: "Alice", email: "a@b.com" })
      .onConflict(["email"])
      .doNothing()
      .toSQL()
    expect(q.sql).toContain("ON CONFLICT")
    expect(q.sql).not.toContain("ON CONSTRAINT")
    expect(q.sql).toContain("DO NOTHING")
  })
})
