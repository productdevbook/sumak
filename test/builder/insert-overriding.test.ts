import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: {
    orders: {
      id: serial().primaryKey(),
      customer_id: integer().notNull(),
      note: text(),
    },
    temp_orders: {
      id: integer().notNull(),
      customer_id: integer().notNull(),
    },
  },
})

const db = sumak({ dialect: pgDialect(), schema })

describe("INSERT OVERRIDING { SYSTEM | USER } VALUE — AST + builder", () => {
  it("builder sets overriding = 'SYSTEM'", () => {
    const node = db
      .insertInto("orders")
      .values({ id: 1, customer_id: 42 })
      .overridingSystemValue()
      .build()
    expect(node.overriding).toBe("SYSTEM")
  })

  it("builder sets overriding = 'USER'", () => {
    const node = db
      .insertInto("orders")
      .values({ id: 99, customer_id: 42 })
      .overridingUserValue()
      .build()
    expect(node.overriding).toBe("USER")
  })

  it("last call wins — overridingUserValue() overrides overridingSystemValue()", () => {
    const node = db
      .insertInto("orders")
      .values({ id: 1, customer_id: 42 })
      .overridingSystemValue()
      .overridingUserValue()
      .build()
    expect(node.overriding).toBe("USER")
  })

  it("builder is immutable — does not mutate the original", () => {
    const base = db.insertInto("orders").values({ id: 1, customer_id: 42 })
    const sys = base.overridingSystemValue()
    const user = base.overridingUserValue()
    expect(base.build().overriding).toBeUndefined()
    expect(sys.build().overriding).toBe("SYSTEM")
    expect(user.build().overriding).toBe("USER")
  })
})

describe("INSERT OVERRIDING SYSTEM VALUE — PG printer", () => {
  it("emits OVERRIDING SYSTEM VALUE between column list and VALUES", () => {
    const result = db
      .insertInto("orders")
      .values({ id: 1, customer_id: 42 })
      .overridingSystemValue()
      .toSQL()
    expect(result.sql).toBe(
      'INSERT INTO "orders" ("id", "customer_id") OVERRIDING SYSTEM VALUE VALUES ($1, $2)',
    )
    expect(result.params).toEqual([1, 42])
  })

  it("emits OVERRIDING USER VALUE between column list and VALUES", () => {
    const result = db
      .insertInto("orders")
      .values({ id: 99, customer_id: 42 })
      .overridingUserValue()
      .toSQL()
    expect(result.sql).toBe(
      'INSERT INTO "orders" ("id", "customer_id") OVERRIDING USER VALUE VALUES ($1, $2)',
    )
    expect(result.params).toEqual([99, 42])
  })

  it("combines with RETURNING", () => {
    const result = db
      .insertInto("orders")
      .values({ id: 1, customer_id: 42 })
      .overridingSystemValue()
      .returningAll()
      .toSQL()
    expect(result.sql).toContain("OVERRIDING SYSTEM VALUE")
    expect(result.sql).toContain("RETURNING")
    // OVERRIDING appears before VALUES; RETURNING appears after.
    expect(result.sql.indexOf("OVERRIDING")).toBeLessThan(result.sql.indexOf("VALUES"))
    expect(result.sql.indexOf("VALUES")).toBeLessThan(result.sql.indexOf("RETURNING"))
  })

  it("combines with INSERT ... SELECT", () => {
    const result = db
      .insertInto("orders")
      .overridingSystemValue()
      .fromSelect(["id", "customer_id"], db.selectFrom("temp_orders").select("id", "customer_id"))
      .toSQL()
    // OVERRIDING sits between the column list and the SELECT source.
    expect(result.sql).toMatch(
      /INSERT INTO "orders" \("id", "customer_id"\) OVERRIDING SYSTEM VALUE SELECT/,
    )
  })

  it("combines with ON CONFLICT DO UPDATE", () => {
    const result = db
      .insertInto("orders")
      .values({ id: 1, customer_id: 42 })
      .overridingSystemValue()
      .onConflict(["id"])
      .doUpdate(({ excluded }) => ({ customer_id: excluded.customer_id }))
      .toSQL()
    expect(result.sql).toContain("OVERRIDING SYSTEM VALUE")
    expect(result.sql).toContain("ON CONFLICT")
    expect(result.sql).toContain("DO UPDATE SET")
  })

  it("on PG emits OVERRIDING SYSTEM VALUE", () => {
    const q = db
      .insertInto("orders")
      .values({ id: 1, customer_id: 42 })
      .overridingSystemValue()
      .toSQL()
    expect(q.sql).toContain("OVERRIDING SYSTEM VALUE")
  })

  it("on PG emits OVERRIDING USER VALUE", () => {
    const q = db
      .insertInto("orders")
      .values({ id: 99, customer_id: 42 })
      .overridingUserValue()
      .toSQL()
    expect(q.sql).toContain("OVERRIDING USER VALUE")
  })

  it("no overriding clause = no OVERRIDING in SQL", () => {
    const result = db.insertInto("orders").values({ id: 1, customer_id: 42 }).toSQL()
    expect(result.sql).not.toContain("OVERRIDING")
  })

  it("schema-aware tables compile through the typed surface", () => {
    const q = db
      .insertInto("orders")
      .values({ id: 1, customer_id: 42, note: "manual" })
      .overridingSystemValue()
      .toSQL()
    expect(q.sql).toContain("OVERRIDING SYSTEM VALUE")
  })
})

describe("INSERT OVERRIDING — non-PG dialects reject", () => {
  const dialects = [
    ["mssql", mssqlDialect],
    ["mysql", mysqlDialect],
    ["sqlite", sqliteDialect],
  ] as const

  it.each(dialects)(
    "%s throws UnsupportedDialectFeatureError on OVERRIDING SYSTEM VALUE",
    (_n, make) => {
      const other = sumak({ dialect: make(), schema })
      const query = other.insertInto("orders").values({ id: 1, customer_id: 42 })
      // @ts-expect-error OVERRIDING SYSTEM VALUE is not available on this dialect
      const overridden = query.overridingSystemValue()
      expect(() => overridden.toSQL()).toThrow(UnsupportedDialectFeatureError)
      expect(() => overridden.toSQL()).toThrow(/OVERRIDING SYSTEM\/USER VALUE/)
    },
  )

  it("mssql throws on OVERRIDING USER VALUE", () => {
    const other = sumak({ dialect: mssqlDialect(), schema })
    const query = other.insertInto("orders").values({ id: 99, customer_id: 42 })
    // @ts-expect-error OVERRIDING USER VALUE is not available on mssql
    const overridden = query.overridingUserValue()
    expect(() => overridden.toSQL()).toThrow(UnsupportedDialectFeatureError)
  })
})
