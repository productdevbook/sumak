import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { generateSchemaCode } from "../../src/introspect/generate.ts"
import { introspectSqlite } from "../../src/introspect/sqlite.ts"
import { DestructiveMigrationError } from "../../src/migrate/diff.ts"
import { readLiveSchema } from "../../src/migrate/live.ts"
import { applyMigration, planMigration } from "../../src/migrate/runner.ts"
import { decimal } from "../../src/mysql.ts"
import { boolean, integer, serial, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { namedEnum } from "../../src/schema/named-enum.ts"
import { defineTable } from "../../src/schema/table.ts"
import { blob } from "../../src/sqlite.ts"
import { sumak } from "../../src/sumak.ts"
import { liveSqliteDialect } from "../helpers/live-server.ts"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const Database = (await import("better-sqlite3" as any)).default as new (
  path: string,
) => BetterSqlite3Database & { close(): void; exec(sql: string): void }

type Raw = BetterSqlite3Database & { close(): void; exec(sql: string): void }
let raw: Raw

beforeEach(() => {
  raw = new Database(":memory:")
})

afterEach(() => {
  raw.close()
})

const sqliteMinor = () => {
  const [row] = raw.prepare("SELECT sqlite_version() AS v").all() as { v: string }[]
  return Number(row!.v.split(".")[1])
}

const mood = namedEnum("mood", ["calm", "it's"])

const make = (values: [string, ...string[]], strict = true) =>
  defineSchema({
    casing: "snake_case",
    tables: {
      items: defineTable(
        "items",
        {
          id: integer().primaryKey(),
          statusText: text().notNull().oneOf(values),
          isOk: boolean(),
          madeAt: timestamp(),
          payloadBytes: blob(),
          unitAmt: decimal(10, 2),
          feeling: mood.column(),
        },
        { strict },
      ),
      kv_store: defineTable(
        "kv_store",
        { theKey: text().primaryKey(), theVal: blob() },
        { strict: true, withoutRowid: true },
      ),
    },
    enums: [mood],
  })

const setup = async (values: [string, ...string[]], dialect = liveSqliteDialect()) => {
  const schema = make(values)
  const db = sumak({ dialect, schema, driver: betterSqlite3Driver(raw) })
  await applyMigration(db, {}, schema)
  return db
}

describe("STRICT and WITHOUT ROWID tables on SQLite", () => {
  it("creates the tables and the database enforces them", async () => {
    await setup(["draft", "it's"])
    const sql = (
      raw.prepare("select sql from sqlite_master where name = 'kv_store'") as unknown as {
        get(): { sql: string }
      }
    ).get().sql
    expect(sql).toBe(
      'CREATE TABLE "kv_store" ("the_key" TEXT PRIMARY KEY NOT NULL, "the_val" BLOB) STRICT, WITHOUT ROWID',
    )
    expect(() => raw.exec("insert into items(id, status_text) values (1, 'zzz')")).toThrow(/CHECK/)
    expect(() =>
      raw.exec("insert into items(id, status_text, is_ok) values (2, 'draft', 'nope')"),
    ).toThrow(/INTEGER/)
    expect(() =>
      raw.exec("insert into items(id, status_text, feeling) values (3, 'draft', 'sad')"),
    ).toThrow(/CHECK/)
  })

  it("round trips blob, decimal strings and the narrowed text", async () => {
    const db = await setup(["draft", "it's"])
    await db
      .insertInto("items")
      .values({
        id: 1,
        statusText: "it's",
        isOk: true,
        payloadBytes: new Uint8Array([0, 1, 255]),
        unitAmt: "12.50",
        feeling: "calm",
      })
      .exec()
    const row = await db
      .selectFrom("items")
      .select("statusText", "isOk", "payloadBytes", "unitAmt", "feeling")
      .one()
    expect(row.statusText).toBe("it's")
    expect(row.isOk).toBe(true)
    expect(Array.from(row.payloadBytes!)).toEqual([0, 1, 255])
    expect(row.unitAmt).toBe("12.50")
    expect(row.feeling).toBe("calm")
  })

  it("a live read of what the schema made plans no step", async () => {
    const db = await setup(["draft", "it's"])
    const schema = make(["draft", "it's"])
    const live = await readLiveSchema(db, schema)
    expect(planMigration(db, live.before, schema).steps).toEqual([])
  })

  it("adding a value drops and adds the CHECK, and the new value is accepted", async () => {
    const db = await setup(["draft", "it's"], sqliteDialect({ version: "3.53" }))
    const next = make(["draft", "it's", "50%"])
    const live = await readLiveSchema(db, next)
    const plan = planMigration(db, live.before, next)
    expect(plan.steps.map((s) => s.sql)).toEqual([
      'ALTER TABLE "items" DROP CONSTRAINT "items_status_text_check"',
      "ALTER TABLE \"items\" ADD CONSTRAINT \"items_status_text_check\" CHECK ((\"status_text\" IN ('draft', 'it''s', '50%')))",
    ])
    expect(plan.hasDestructiveSteps).toBe(false)
    if (sqliteMinor() < 53) {
      await expect(applyMigration(db, live.before, next)).rejects.toThrow("from 3.53.0")
      return
    }
    await applyMigration(db, live.before, next)
    raw.exec("insert into items(id, status_text) values (1, '50%')")
    const again = await readLiveSchema(db, next)
    expect(planMigration(db, again.before, next).steps).toEqual([])
  })

  it("dropping STRICT is destructive, for text gets a numeric affinity, and keeps the rows", async () => {
    const db = await setup(["draft"])
    raw.exec("insert into items(id, status_text) values (7, 'draft')")
    const next = make(["draft"], false)
    const live = await readLiveSchema(db, next)
    await expect(applyMigration(db, live.before, next)).rejects.toThrow(DestructiveMigrationError)
    await applyMigration(db, live.before, next, { allowDestructive: true })
    expect(await betterSqlite3Driver(raw).query("select id, status_text from items", [])).toEqual([
      { id: 7, status_text: "draft" },
    ])
    raw.exec("insert into items(id, status_text, is_ok) values (8, 'draft', 'loose')")
    const again = await readLiveSchema(db, next)
    expect(planMigration(db, again.before, next).steps).toEqual([])
  })

  it("reads the flags back and generates the schema code", async () => {
    await setup(["draft", "it's"])
    const code = generateSchemaCode(await introspectSqlite(betterSqlite3Driver(raw)))
    expect(code).toContain('import { blob } from "sumak/sqlite"')
    expect(code).toContain('statusText: text().oneOf(["draft","it\'s"]).notNull(),')
    expect(code).toContain("payloadBytes: blob(),")
    expect(code).toMatch(/strict: true,\n\s+withoutRowid: true,\n\s+\}\),\n\s+\},\n\}\)/)
  })

  it("a schema that uses none of it is unchanged on a plain table", async () => {
    const schema = defineSchema({ tables: { plain: { id: serial().primaryKey(), n: text() } } })
    const db = sumak({ dialect: liveSqliteDialect(), schema, driver: betterSqlite3Driver(raw) })
    await applyMigration(db, {}, schema)
    const live = await readLiveSchema(db, schema)
    expect(planMigration(db, live.before, schema).steps).toEqual([])
  })
})
