import { describe, expect, it } from "vitest"

import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { count, lower } from "../../src/pg.ts"
import { val } from "../../src/query/expression.ts"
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
        dept: text().notNull(),
        age: integer(),
      },
    },
  }),
})

describe("orderBy with Expression", () => {
  it("orderBy with string column (existing)", () => {
    const q = db.selectFrom("users").select("id", "name").orderBy("name").toSQL()
    expect(q.sql).toContain("ORDER BY")
    expect(q.sql).toContain('"name"')
  })

  it("orderBy with Expression", () => {
    const q = db
      .selectFrom("users")
      .select("id", "name")
      .orderBy(() => lower(val("test")), "DESC")
      .toSQL()
    expect(q.sql).toContain("ORDER BY")
    expect(q.sql).toContain("LOWER(")
    expect(q.sql).toContain("DESC")
  })

  it("mixed orderBy: column + expression", () => {
    const q = db
      .selectFrom("users")
      .select("id", "name")
      .orderBy("id")
      .orderBy(() => lower(val("test")), "ASC")
      .toSQL()
    expect(q.sql).toContain("ORDER BY")
    expect(q.sql).toContain('"id"')
    expect(q.sql).toContain("LOWER(")
  })
})

describe("groupBy with Expression", () => {
  it("groupBy with string column (existing)", () => {
    const q = db.selectFrom("users").select("dept").select({ cnt: count() }).groupBy("dept").toSQL()
    expect(q.sql).toContain("GROUP BY")
    expect(q.sql).toContain('"dept"')
  })

  it("groupBy with Expression", () => {
    const q = db
      .selectFrom("users")
      .selectAll()
      .groupBy(() => lower(val("test")))
      .toSQL()
    expect(q.sql).toContain("GROUP BY")
    expect(q.sql).toContain("LOWER(")
  })

  it("mixed groupBy: column + expression", () => {
    const q = db
      .selectFrom("users")
      .selectAll()
      .groupBy("dept")
      .groupBy(() => lower(val("test")))
      .toSQL()
    expect(q.sql).toContain("GROUP BY")
    expect(q.sql).toContain('"dept"')
    expect(q.sql).toContain("LOWER(")
  })
})

describe("orderBy embedded direction detection", () => {
  it("SELECT orderBy('price DESC') throws with a helpful message", () => {
    const db = sumak({
      dialect: pgDialect(),
      schema: defineSchema({ tables: { t: { id: serial().primaryKey(), price: integer() } } }),
    })
    expect(() =>
      db
        .selectFrom("t")
        .select("id")
        .orderBy("price DESC" as any),
    ).toThrow(/may not contain spaces/)
  })

  it("DELETE orderBy('price DESC') throws with a helpful message", () => {
    const db = sumak({
      dialect: mysqlDialect(),
      schema: defineSchema({ tables: { t: { id: serial().primaryKey(), price: integer() } } }),
    })
    expect(() => db.deleteFrom("t").orderBy("price DESC" as any)).toThrow(/may not contain spaces/)
  })

  it("UPDATE orderBy('price DESC') throws with a helpful message", () => {
    const db = sumak({
      dialect: mysqlDialect(),
      schema: defineSchema({ tables: { t: { id: serial().primaryKey(), price: integer() } } }),
    })
    expect(() => db.update("t").orderBy("price DESC" as any)).toThrow(/may not contain spaces/)
  })

  it("SELECT orderBy('price', 'DESC') works correctly", () => {
    const db = sumak({
      dialect: pgDialect(),
      schema: defineSchema({ tables: { t: { id: serial().primaryKey(), price: integer() } } }),
    })
    const r = db.selectFrom("t").select("id").orderBy("id", "DESC").toSQL()
    expect(r.sql).toContain('ORDER BY "id" DESC')
  })
})
