import { createRequire } from "node:module"

import { beforeEach, describe, expect, it } from "vitest"

import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Driver } from "../../src/driver/types.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { InvalidConfigError } from "../../src/errors.ts"
import { sql as sqlTag } from "../../src/index.ts"
import { introspect } from "../../src/introspect/index.ts"
import { readLiveSchema } from "../../src/migrate/live.ts"
import { applyMigration, planMigration } from "../../src/migrate/runner.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"

const Database = createRequire(import.meta.url)("better-sqlite3") as new (
  path: string,
) => BetterSqlite3Database & { exec(sql: string): void }

let raw: BetterSqlite3Database & { exec(sql: string): void }

beforeEach(() => {
  raw = new Database(":memory:")
  raw.exec(`
    CREATE TABLE other_svc_users (id integer PRIMARY KEY);
    CREATE INDEX other_idx ON other_svc_users (id);
    CREATE TABLE other_svc_shared (id integer PRIMARY KEY);
    CREATE TABLE orders (
      id integer PRIMARY KEY,
      user_id integer REFERENCES other_svc_users (id)
    );
  `)
})

const tables = { orders: { id: integer().primaryKey(), user_id: integer() } }

const plan = async (exclude: string[]) => {
  const schema = defineSchema({ tables })
  const db = sumak({ dialect: sqliteDialect(), driver: betterSqlite3Driver(raw), schema })
  const live = await readLiveSchema(db, schema, { exclude })
  const steps = planMigration(db, live.before, schema, { allowDestructive: true }).steps
  return { live, sql: steps.map((s) => s.sql) }
}

describe("a hidden column of a virtual table", () => {
  it("is not a column to declare or to drop", async () => {
    const inner = betterSqlite3Driver(raw)
    const withHidden = (d: Driver): Driver => ({
      ...d,
      async query(sql, params, options) {
        const rows = await d.query(sql, params, options)
        if (!sql.includes('table_xinfo("orders")')) return rows
        return [
          ...rows,
          { cid: 9, name: "rank", type: "", notnull: 0, dflt_value: null, pk: 0, hidden: 1 },
        ]
      },
      ...(d.transaction
        ? { transaction: (fn, options) => d.transaction!((tx) => fn(withHidden(tx)), options) }
        : {}),
    })
    const driver = withHidden(inner)
    const schema = defineSchema({ tables })
    const read = await introspect(driver, "sqlite", { include: ["orders"] })
    expect(read.tables[0]!.columns.map((c) => c.name)).toEqual(["id", "user_id"])
    const db = sumak({ dialect: sqliteDialect(), driver, schema })
    const live = await readLiveSchema(db, schema, { exclude: ["other_svc_*"] })
    expect(live.removals).toEqual([])
  })
})

describe("exclude on SQLite", () => {
  it("leaves excluded tables alone and only warns about a foreign key to one", async () => {
    const { live, sql } = await plan(["other_svc_*"])
    expect(live.removals).toEqual([])
    expect(live.warnings).toEqual([
      'foreign key (user_id) on "orders" references the excluded table "other_svc_users"; it is not compared',
    ])
    expect(sql).toEqual([])
  })

  it("lets the last match win", async () => {
    const { live, sql } = await plan(["other_svc_*", "!other_svc_shared"])
    expect(live.removals).toEqual(["table other_svc_shared"])
    expect(sql).toEqual(['DROP TABLE IF EXISTS "other_svc_shared"'])
  })

  it("refuses a declared table that a pattern excludes", async () => {
    await expect(plan(["*"])).rejects.toThrow(InvalidConfigError)
  })

  it("filters introspect()", async () => {
    const read = await introspect(betterSqlite3Driver(raw), "sqlite", { exclude: ["other_svc_*"] })
    expect(read.tables.map((t) => t.name)).toEqual(["orders"])
    expect(read.tables[0]!.columns[1]!.references).toBeUndefined()
    expect(read.warnings).toEqual([
      'foreign key (user_id) on "orders" references the excluded table "other_svc_users"; it is left out',
    ])
  })
})

describe("a rebuilt table with a foreign key to an excluded table", () => {
  const foreignKeys = async () =>
    (await betterSqlite3Driver(raw).query("PRAGMA foreign_key_list(orders)", [])).map((r) => [
      r.from,
      r.table,
      r.to,
      r.on_delete,
    ])

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const push = async (columns: any) => {
    const declared: Record<string, any> = { orders: columns }
    const schema = defineSchema({ tables })
    const db = sumak({ dialect: sqliteDialect(), driver: betterSqlite3Driver(raw), schema })
    const read = () => readLiveSchema(db, declared, { exclude: ["other_svc_*"] })
    await applyMigration(db, (await read()).before, declared, { allowDestructive: true })
    return planMigration(db, (await read()).before, declared).steps.map((s) => s.sql)
  }

  beforeEach(() => {
    raw.exec(`
      DROP TABLE orders;
      CREATE TABLE orders (
        id integer PRIMARY KEY,
        user_id integer REFERENCES other_svc_users (id) ON DELETE CASCADE,
        state text DEFAULT 'new'
      );
      INSERT INTO other_svc_users VALUES (7);
      INSERT INTO orders VALUES (1, 7, 'new');
    `)
  })

  it("keeps the key", async () => {
    const left = await push({ ...tables.orders, state: text().defaultTo("open") })
    expect(left).toEqual([])
    expect(await foreignKeys()).toEqual([["user_id", "other_svc_users", "id", "CASCADE"]])
    expect(await betterSqlite3Driver(raw).query("SELECT * FROM orders", [])).toEqual([
      { id: 1, user_id: 7, state: "new" },
    ])
  })

  it("does not add a key the schema declares a second time", async () => {
    const user_id = integer().references("other_svc_users", "id").onDelete("CASCADE")
    await push({ ...tables.orders, user_id, state: text().defaultTo("open") })
    expect(await foreignKeys()).toEqual([["user_id", "other_svc_users", "id", "CASCADE"]])
  })

  it("lets the key go with its column", async () => {
    const left = await push({ id: tables.orders.id, state: text().defaultTo("new") })
    expect(left).toEqual([])
    expect(await foreignKeys()).toEqual([])
    expect(await betterSqlite3Driver(raw).query("SELECT * FROM orders", [])).toEqual([
      { id: 1, state: "new" },
    ])
  })
})

describe("the spelling of a live SQLite table", () => {
  it("does not rebuild for quotes, case and spaces in a check or a generated column", async () => {
    raw.exec(`
      DROP TABLE orders;
      CREATE TABLE orders (
        id INTEGER PRIMARY KEY,
        price INTEGER DEFAULT 0,
        twice INTEGER GENERATED ALWAYS AS ("price"*2) STORED,
        CONSTRAINT price_ok CHECK ("price">=0)
      );
    `)
    const schema = defineSchema({
      tables: {
        orders: defineTable(
          "orders",
          {
            id: integer().primaryKey(),
            price: integer().defaultTo(0),
            twice: integer().generatedAlwaysAs(sqlTag.unsafe("price * 2"), { stored: true }),
          },
          { constraints: { checks: [{ name: "price_ok", expression: "price >= 0" }] } },
        ),
      },
    })
    const db = sumak({ dialect: sqliteDialect(), driver: betterSqlite3Driver(raw), schema })
    const live = await readLiveSchema(db, schema, { exclude: ["other_svc_*"] })
    expect(live.removals).toEqual([])
    expect(planMigration(db, live.before, schema).steps.map((s) => s.sql)).toEqual([])
  })
})
