import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { val } from "../../src/query/expression.ts"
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

describe("onConflict().doUpdate (plain object)", () => {
  it("generates parameterized SET from object", () => {
    const q = db
      .insertInto("users")
      .values({ name: "Alice", email: "a@b.com" })
      .onConflict(["email"])
      .doUpdate({ name: "Alice Updated" })
      .toSQL()
    expect(q.sql).toContain("ON CONFLICT")
    expect(q.sql).toContain("DO UPDATE SET")
    expect(q.params).toContain("Alice Updated")
  })

  it("multiple SET columns", () => {
    const q = db
      .insertInto("users")
      .values({ name: "Alice", email: "a@b.com" })
      .onConflict(["email"])
      .doUpdate({ name: "Bob", email: "b@b.com" })
      .toSQL()
    expect(q.sql).toContain("DO UPDATE SET")
    expect(q.params).toContain("Bob")
    expect(q.params).toContain("b@b.com")
  })

  it("Expression-based still works", () => {
    const q = db
      .insertInto("users")
      .values({ name: "Alice", email: "a@b.com" })
      .onConflict(["email"])
      .doUpdate({ name: val("Updated") })
      .toSQL()
    expect(q.sql).toContain("DO UPDATE SET")
  })

  it(".doUpdate({}) throws — no empty SET allowed", () => {
    expect(() =>
      db
        .insertInto("users")
        .values({ name: "a", email: "x@x.com" })
        .onConflict(["id"])
        .doUpdate({})
        .toSQL(),
    ).toThrow(/at least one column/i)
  })
})

describe('excluded() helper produces `EXCLUDED."col"`, not `"EXCLUDED.col"`', () => {
  const db = sumak({
    dialect: pgDialect(),
    schema: defineSchema({
      tables: {
        users: {
          id: serial().primaryKey(),
          email: text().notNull(),
          name: text().notNull(),
        },
      },
    }),
  })

  it("references the pseudo-table correctly in ON CONFLICT DO UPDATE", () => {
    const q = db
      .insertInto("users")
      .values({ email: "a@b.com", name: "Alice" })
      .onConflict(["email"])
      .doUpdate(({ excluded }) => ({ name: excluded.name }))
      .toSQL()
    // Correct form: "excluded"."name" (two quoted identifiers).
    // Bug form:     "excluded.name"    (one identifier with a literal dot).
    expect(q.sql).toContain('"excluded"."name"')
    expect(q.sql).not.toContain('"excluded.name"')
  })
})
