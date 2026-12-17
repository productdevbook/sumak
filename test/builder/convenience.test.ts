import { describe, expect, it } from "vitest"

import { compileDDL, ddl } from "../../src/ddl.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { column } from "../../src/query/expression.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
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
        age: integer(),
      },
    },
  }),
})

describe("orWhere()", () => {
  it("first orWhere acts as regular where", () => {
    const q = db
      .selectFrom("users")
      .select("id")
      .orWhere(({ users }) => users.name.eq("Alice"))
      .toSQL()
    expect(q.sql).toContain("WHERE")
    expect(q.sql).not.toContain("OR")
  })

  it("orWhere after where produces OR", () => {
    const q = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.name.eq("Alice"))
      .orWhere(({ users }) => users.name.eq("Bob"))
      .toSQL()
    expect(q.sql).toContain("OR")
  })

  it("mixed where + orWhere + where", () => {
    const q = db
      .selectFrom("users")
      .select("id")
      .where(({ users }) => users.name.eq("Alice"))
      .orWhere(({ users }) => users.name.eq("Bob"))
      .where(({ users }) => users.age.gt(18))
      .toSQL()
    // (name = Alice OR name = Bob) AND age > 18
    expect(q.sql).toContain("OR")
    expect(q.sql).toContain("AND")
  })
})

describe("cast()", () => {
  it("inline CAST on column", () => {
    const q = db
      .selectFrom("users")
      .select({ ageText: column<number>("age").cast<string>("text") })
      .toSQL()
    expect(q.sql).toContain("CAST(")
    expect(q.sql).toContain("AS text")
  })
})

describe("TRUNCATE TABLE", () => {
  it("basic TRUNCATE", () => {
    const node = ddl(db).truncateTable("users").build()
    const q = compileDDL(db, node)
    expect(q.sql).toContain("TRUNCATE TABLE")
    expect(q.sql).toContain('"users"')
  })

  it("TRUNCATE with CASCADE", () => {
    const node = ddl(db).truncateTable("users").cascade().build()
    const q = compileDDL(db, node)
    expect(q.sql).toContain("CASCADE")
  })

  it("TRUNCATE with RESTART IDENTITY", () => {
    const node = ddl(db).truncateTable("users").restartIdentity().build()
    const q = compileDDL(db, node)
    expect(q.sql).toContain("RESTART IDENTITY")
  })

  it("TRUNCATE with RESTART IDENTITY CASCADE", () => {
    const node = ddl(db).truncateTable("users").restartIdentity().cascade().build()
    const q = compileDDL(db, node)
    expect(q.sql).toContain("RESTART IDENTITY")
    expect(q.sql).toContain("CASCADE")
  })
})
