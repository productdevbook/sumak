import { describe, expect, it } from "vitest"

import type { BetweenNode, SelectNode } from "../../src/ast/nodes.ts"
import { createSelectNode } from "../../src/ast/nodes.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { MssqlPrinter } from "../../src/printer/mssql.ts"
import { MysqlPrinter } from "../../src/printer/mysql.ts"
import { PgPrinter } from "../../src/printer/pg.ts"
import { SqlitePrinter } from "../../src/printer/sqlite.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const db = sumak({
  dialect: pgDialect(),
  schema: defineSchema({
    tables: {
      products: {
        id: serial().primaryKey(),
        name: text().notNull(),
        price: integer().notNull(),
        cost: integer().notNull(),
      },
    },
  }),
})

describe("Column-to-column comparisons", () => {
  it("eq", () => {
    const q = db
      .selectFrom("products")
      .select("id")
      .where(({ products }) => products.price.eq(products.cost))
      .toSQL()
    expect(q.sql).toContain('"price" = "cost"')
  })

  it("neq", () => {
    const q = db
      .selectFrom("products")
      .select("id")
      .where(({ products }) => products.price.neq(products.cost))
      .toSQL()
    expect(q.sql).toContain('"price" != "cost"')
  })

  it("gt", () => {
    const q = db
      .selectFrom("products")
      .select("id")
      .where(({ products }) => products.price.gt(products.cost))
      .toSQL()
    expect(q.sql).toContain('"price" > "cost"')
  })

  it("lt", () => {
    const q = db
      .selectFrom("products")
      .select("id")
      .where(({ products }) => products.price.lt(products.cost))
      .toSQL()
    expect(q.sql).toContain('"price" < "cost"')
  })

  it("gte", () => {
    const q = db
      .selectFrom("products")
      .select("id")
      .where(({ products }) => products.price.gte(products.cost))
      .toSQL()
    expect(q.sql).toContain('"price" >= "cost"')
  })

  it("lte", () => {
    const q = db
      .selectFrom("products")
      .select("id")
      .where(({ products }) => products.price.lte(products.cost))
      .toSQL()
    expect(q.sql).toContain('"price" <= "cost"')
  })
})

describe("Multi-row insert", () => {
  it("inserts multiple rows", () => {
    const q = db
      .insertInto("products")
      .values([
        { name: "A", price: 10, cost: 5 },
        { name: "B", price: 20, cost: 10 },
        { name: "C", price: 30, cost: 15 },
      ])
      .toSQL()
    expect(q.sql).toContain("VALUES")
    expect(q.params).toHaveLength(9)
  })

  it("single row in an array", () => {
    const q = db
      .insertInto("products")
      .values([{ name: "A", price: 10, cost: 5 }])
      .toSQL()
    expect(q.params).toHaveLength(3)
  })
})

describe("distinctFrom dialect rewrites", () => {
  it("MySQL: distinctFrom → NOT (a <=> b)", () => {
    const db = sumak({
      dialect: mysqlDialect(),
      schema: defineSchema({ tables: { users: { id: serial().primaryKey(), age: integer() } } }),
    })
    const r = db
      .selectFrom("users")
      .where(({ users }) => users.age.distinctFrom(null))
      .select("id")
      .toSQL()
    expect(r.sql).toContain("<=>")
    expect(r.sql).toContain("NOT")
    expect(r.sql).not.toContain("IS DISTINCT FROM")
  })

  it("MySQL: distinctFrom(negate) → a <=> b", () => {
    const db = sumak({
      dialect: mysqlDialect(),
      schema: defineSchema({ tables: { users: { id: serial().primaryKey(), age: integer() } } }),
    })
    const r = db
      .selectFrom("users")
      .where(({ users }) => users.age.distinctFrom(null, { negate: true }))
      .select("id")
      .toSQL()
    expect(r.sql).toContain("<=>")
    expect(r.sql).not.toContain("IS NOT DISTINCT FROM")
  })

  it("SQLite: distinctFrom → IS NOT / IS (native null-safe)", () => {
    const db = sumak({
      dialect: sqliteDialect(),
      schema: defineSchema({ tables: { users: { id: serial().primaryKey(), age: integer() } } }),
    })
    const r = db
      .selectFrom("users")
      .where(({ users }) => users.age.distinctFrom(null))
      .select("id")
      .toSQL()
    expect(r.sql).toContain("IS NOT")
    expect(r.sql).not.toContain("DISTINCT FROM")
  })

  it("MSSQL: distinctFrom throws (no pre-2022 equivalent)", () => {
    const db = sumak({
      dialect: mssqlDialect(),
      schema: defineSchema({ tables: { users: { id: serial().primaryKey(), age: integer() } } }),
    })
    expect(() =>
      db
        .selectFrom("users")
        .where(({ users }) => users.age.distinctFrom(null))
        .select("id")
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })

  it("PG: distinctFrom keeps native IS [NOT] DISTINCT FROM", () => {
    const db = sumak({
      dialect: pgDialect(),
      schema: defineSchema({ tables: { users: { id: serial().primaryKey(), age: integer() } } }),
    })
    const r = db
      .selectFrom("users")
      .where(({ users }) => users.age.distinctFrom(null))
      .select("id")
      .toSQL()
    expect(r.sql).toContain("IS DISTINCT FROM")
  })
})

describe("distinctFrom on PG keeps IS DISTINCT FROM", () => {
  it("MSSQL still throws", () => {
    const db = sumak({
      dialect: mssqlDialect(),
      schema: defineSchema({ tables: { users: { id: serial().primaryKey(), age: integer() } } }),
    })
    expect(() =>
      db
        .selectFrom("users")
        .where(({ users }) => users.age.distinctFrom(null))
        .select("id")
        .toSQL(),
    ).toThrow(UnsupportedDialectFeatureError)
  })

  it("MySQL rewrites to <=>", () => {
    const db = sumak({
      dialect: mysqlDialect(),
      schema: defineSchema({ tables: { users: { id: serial().primaryKey(), age: integer() } } }),
    })
    const r = db
      .selectFrom("users")
      .where(({ users }) => users.age.distinctFrom(null, { negate: true }))
      .select("id")
      .toSQL()
    expect(r.sql).toContain("<=>")
  })

  it("SQLite uses IS / IS NOT", () => {
    const db = sumak({
      dialect: sqliteDialect(),
      schema: defineSchema({ tables: { users: { id: serial().primaryKey(), age: integer() } } }),
    })
    const r = db
      .selectFrom("users")
      .where(({ users }) => users.age.distinctFrom(null))
      .select("id")
      .toSQL()
    expect(r.sql).toContain("IS NOT")
  })
})

describe("BETWEEN SYMMETRIC is PG-only", () => {
  const between: BetweenNode = {
    type: "between",
    expr: { type: "column_ref", column: "age" },
    low: { type: "literal", value: 18 },
    high: { type: "literal", value: 65 },
    negated: false,
    symmetric: true,
  }
  const node: SelectNode = {
    ...createSelectNode(),
    columns: [{ type: "star" }],
    from: { type: "table_ref", name: "t" },
    where: between,
  }

  it("MySQL throws", () => {
    expect(() => new MysqlPrinter().print(node)).toThrow(UnsupportedDialectFeatureError)
  })

  it("SQLite throws", () => {
    expect(() => new SqlitePrinter().print(node)).toThrow(UnsupportedDialectFeatureError)
  })

  it("MSSQL throws", () => {
    expect(() => new MssqlPrinter().print(node)).toThrow(UnsupportedDialectFeatureError)
  })

  it("PG still emits SYMMETRIC", () => {
    const r = new PgPrinter().print(node)
    expect(r.sql).toContain("BETWEEN SYMMETRIC")
  })
})
