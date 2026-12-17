import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      email: text().notNull(),
    },
    staging: {
      id: serial().primaryKey(),
      name: text().notNull(),
      email: text().notNull(),
    },
  },
})

const db = sumak({ dialect: pgDialect(), schema })

describe("MergeBuilder", () => {
  it("builds MERGE with whenMatched().update()", () => {
    const q = db
      .mergeInto("users")
      .using("staging", "s", ({ users, s }) => users.id.eq(s.id))
      .whenMatched()
      .update({ name: "updated" })
    const r = q.toSQL()
    expect(r.sql).toContain("MERGE INTO")
    expect(r.sql).toContain("USING")
    expect(r.sql).toContain("WHEN MATCHED THEN UPDATE SET")
    expect(r.params.length).toBeGreaterThan(0)
  })

  it("builds MERGE with whenNotMatched().insert()", () => {
    const q = db
      .mergeInto("users")
      .using("staging", "s", ({ users, s }) => users.id.eq(s.id))
      .whenNotMatched()
      .insert({ name: "Alice", email: "a@b.com" })
    const r = q.toSQL()
    expect(r.sql).toContain("WHEN NOT MATCHED THEN INSERT")
    expect(r.sql).toContain("VALUES")
  })

  it("builds MERGE with whenMatched().delete()", () => {
    const q = db
      .mergeInto("users")
      .using("staging", "s", ({ users, s }) => users.id.eq(s.id))
      .whenMatched()
      .delete()
    const r = q.toSQL()
    expect(r.sql).toContain("WHEN MATCHED THEN DELETE")
  })

  it("builds MERGE with multiple WHEN clauses", () => {
    const q = db
      .mergeInto("users")
      .using("staging", "s", ({ users, s }) => users.id.eq(s.id))
      .whenMatched()
      .update({ name: "updated" })
      .whenNotMatched()
      .insert({ name: "new", email: "n@b.com" })
    const r = q.toSQL()
    expect(r.sql).toContain("WHEN MATCHED")
    expect(r.sql).toContain("WHEN NOT MATCHED")
  })

  it("works with MSSQL dialect", () => {
    const mdb = sumak({ dialect: mssqlDialect(), schema })
    const q = mdb
      .mergeInto("users")
      .using("staging", "s", ({ users, s }) => users.id.eq(s.id))
      .whenMatched()
      .update({ name: "Bob" })
      .whenNotMatched()
      .insert({ name: "Alice", email: "a@b.com" })
    const r = q.toSQL()
    expect(r.sql).toContain("[users]")
    expect(r.sql).toContain("[staging]")
    expect(r.sql).toContain("@p")
  })
})

describe("mergeInto() — source and alias", () => {
  it("builds MERGE with a source and an alias", () => {
    const q = db
      .mergeInto("users")
      .using("staging", "s", ({ users, s }) => users.id.eq(s.id))
      .whenMatched()
      .update({ name: "updated" })
      .whenNotMatched()
      .insert({ name: "Alice", email: "a@b.com" })
    const r = q.toSQL()
    expect(r.sql).toContain("MERGE INTO")
    expect(r.sql).toContain("USING")
    expect(r.sql).toContain('"s"')
    expect(r.sql).toContain("WHEN MATCHED THEN UPDATE SET")
    expect(r.sql).toContain("WHEN NOT MATCHED THEN INSERT")
  })

  it("alias defaults to source table name when omitted", () => {
    const q = db
      .mergeInto("users")
      .using("staging", ({ users, staging }) => users.id.eq(staging.id))
      .whenMatched()
      .update({ name: "x" })
    const r = q.toSQL()
    expect(r.sql).toContain("MERGE INTO")
    expect(r.sql).toContain("USING")
    // Alias is the source name — the unaliased source appears in SQL.
    expect(r.sql).toContain('"staging"')
  })
})
