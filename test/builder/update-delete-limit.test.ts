import { describe, expect, it } from "vitest"

import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

describe("UPDATE with ORDER BY and LIMIT (MySQL)", () => {
  const db = sumak({
    dialect: mysqlDialect(),
    schema: defineSchema({
      tables: {
        users: { id: serial().primaryKey(), name: text().notNull(), age: integer() },
      },
    }),
  })

  it("UPDATE ... ORDER BY ... LIMIT", () => {
    const q = db
      .update("users")
      .set({ name: "Bob" })
      .where(({ users }) => users.age.eq(0))
      .orderBy("id", "ASC")
      .limit(10)
      .toSQL()
    expect(q.sql).toContain("UPDATE")
    expect(q.sql).toContain("ORDER BY")
    expect(q.sql).toContain("LIMIT")
  })

  it("UPDATE without ORDER BY/LIMIT still works", () => {
    const q = db
      .update("users")
      .set({ name: "Alice" })
      .where(({ users }) => users.id.eq(1))
      .toSQL()
    expect(q.sql).not.toContain("ORDER BY")
    expect(q.sql).not.toContain("LIMIT")
  })
})

describe("DELETE with ORDER BY and LIMIT (MySQL)", () => {
  const db = sumak({
    dialect: mysqlDialect(),
    schema: defineSchema({
      tables: {
        users: { id: serial().primaryKey(), name: text().notNull() },
      },
    }),
  })

  it("DELETE ... ORDER BY ... LIMIT", () => {
    const q = db
      .deleteFrom("users")
      .where(({ users }) => users.name.eq("test"))
      .orderBy("id", "DESC")
      .limit(5)
      .toSQL()
    expect(q.sql).toContain("DELETE FROM")
    expect(q.sql).toContain("ORDER BY")
    expect(q.sql).toContain("LIMIT")
    expect(q.sql).toContain("DESC")
  })
})

describe("PG UPDATE with ORDER BY/LIMIT", () => {
  const db = sumak({
    dialect: pgDialect(),
    schema: defineSchema({
      tables: {
        users: { id: serial().primaryKey(), name: text().notNull() },
      },
    }),
  })

  it("PG UPDATE with ORDER BY/LIMIT changes the rows of a CTE", () => {
    expect(
      db.update("users").set({ name: "Bob" }).allRows().orderBy("id").limit(1).toSQL().sql,
    ).toBe(
      'WITH "sumak_rows" AS MATERIALIZED (SELECT "id" FROM "users" ORDER BY "id" ASC LIMIT $1 FOR UPDATE) UPDATE "users" SET "name" = $2 WHERE ("id") IN (SELECT "id" FROM "sumak_rows")',
    )
  })
})
