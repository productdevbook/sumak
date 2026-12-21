import { afterEach, beforeEach, describe, expect, it } from "vitest"

import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { introspectSqlite } from "../../src/introspect/sqlite.ts"
import { readLiveSchema } from "../../src/migrate/live.ts"
import { applyMigration, planMigration } from "../../src/migrate/runner.ts"
import {
  bigint,
  bigserial,
  boolean,
  bytea,
  char,
  date,
  doublePrecision,
  integer,
  json,
  jsonb,
  numeric,
  real,
  serial,
  smallint,
  text,
  time,
  timestamp,
  timestamptz,
  uuid,
  varchar,
} from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { liveSqliteDialect } from "../helpers/live-server.ts"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const Database = (await import("better-sqlite3" as any)).default as new (
  path: string,
) => BetterSqlite3Database & { close(): void; exec(sql: string): void }

let raw: BetterSqlite3Database & { close(): void; exec(sql: string): void }

beforeEach(() => {
  raw = new Database(":memory:")
})

afterEach(() => {
  raw.close()
})

describe("sqlite column types", () => {
  it("inserts without an id into a serial primary key", async () => {
    const tables = { sct_users: { id: serial().primaryKey(), name: text().notNull() } }
    const db = sumak({
      dialect: liveSqliteDialect(),
      driver: betterSqlite3Driver(raw),
      schema: defineSchema({ tables }),
    })
    await applyMigration(db, {}, tables)

    await db.insertInto("sct_users").values({ name: "a" }).exec()
    await db.insertInto("sct_users").values({ name: "b" }).exec()
    const rows = await db.selectFrom("sct_users").select("id", "name").many()
    expect(rows).toEqual([
      { id: 1, name: "a" },
      { id: 2, name: "b" },
    ])
  })

  it("inserts without an id into a bigserial primary key", async () => {
    const tables = { sct_big: { id: bigserial().primaryKey(), name: text().notNull() } }
    const db = sumak({
      dialect: liveSqliteDialect(),
      driver: betterSqlite3Driver(raw),
      schema: defineSchema({ tables }),
    })
    await applyMigration(db, {}, tables)
    await db.insertInto("sct_big").values({ name: "a" }).exec()
    expect(await db.selectFrom("sct_big").select("id").many()).toEqual([{ id: 1n }])
  })

  it("stores and reads back a table with every factory type, then plans no changes", async () => {
    const tables = {
      sct_all: {
        id: serial().primaryKey(),
        c_smallint: smallint().notNull(),
        c_integer: integer().notNull(),
        c_bigint: bigint().notNull(),
        c_text: text().notNull(),
        c_varchar: varchar(50).notNull(),
        c_char: char(3).notNull(),
        c_boolean: boolean().notNull().defaultTo(true),
        c_timestamp: timestamp().notNull(),
        c_timestamptz: timestamptz().notNull(),
        c_date: date().notNull(),
        c_time: time().notNull(),
        c_uuid: uuid().notNull(),
        c_json: json().notNull(),
        c_jsonb: jsonb().notNull(),
        c_numeric: numeric(10, 2).notNull(),
        c_real: real().notNull(),
        c_double: doublePrecision().notNull(),
        c_bytea: bytea().notNull(),
      },
    }
    const driver = betterSqlite3Driver(raw)
    const db = sumak({ dialect: liveSqliteDialect(), driver, schema: defineSchema({ tables }) })
    await applyMigration(db, {}, tables)

    const buffer = (globalThis as unknown as { Buffer: { from(a: number[]): unknown } }).Buffer
    await db
      .insertInto("sct_all")
      .values({
        c_smallint: 7,
        c_integer: 42,
        c_bigint: 123456789012,
        c_text: "héllo ✓",
        c_varchar: "ünï",
        c_char: "abc",
        c_timestamp: "2024-05-06T07:08:09.000Z",
        c_timestamptz: "2024-05-06T07:08:09.000Z",
        c_date: "2024-05-06",
        c_time: "07:08:09",
        c_uuid: "12345678901234567890123456789012",
        c_json: { n: 1.5 },
        c_jsonb: [1, 2],
        c_numeric: 12.34,
        c_real: 1.5,
        c_double: 2.25,
        c_bytea: buffer.from([1, 2, 3]),
      } as never)
      .exec()

    const [row] = (await db.selectFrom("sct_all").selectAll().many()) as Record<string, unknown>[]
    expect(row).toMatchObject({
      id: 1,
      c_smallint: 7,
      c_integer: 42,
      c_bigint: 123456789012n,
      c_text: "héllo ✓",
      c_varchar: "ünï",
      c_char: "abc",
      c_boolean: true,
      c_timestamp: new Date("2024-05-06T07:08:09.000Z"),
      c_timestamptz: new Date("2024-05-06T07:08:09.000Z"),
      c_date: "2024-05-06",
      c_time: "07:08:09",
      c_uuid: "12345678901234567890123456789012",
      c_json: { n: 1.5 },
      c_jsonb: [1, 2],
      c_numeric: "12.34",
      c_real: 1.5,
      c_double: 2.25,
    })
    expect(Array.from(row!.c_bytea as Uint8Array)).toEqual([1, 2, 3])

    const live = await readLiveSchema(db, tables)
    expect(planMigration(db, live.before, tables).steps).toEqual([])
    expect(live.warnings).toEqual([])
    expect(live.removals).toEqual([])
  })

  it("introspects a rowid alias as serial", async () => {
    const tables = { sct_intro: { id: serial().primaryKey(), name: text() } }
    const driver = betterSqlite3Driver(raw)
    const db = sumak({ dialect: liveSqliteDialect(), driver, schema: defineSchema({ tables }) })
    await applyMigration(db, {}, tables)
    const schema = await introspectSqlite(driver)
    const id = schema.tables
      .find((t) => t.name === "sct_intro")!
      .columns.find((c) => c.name === "id")
    expect(id).toMatchObject({ dataType: "serial", isPrimaryKey: true })
  })

  it("warns about a serial column an older version created, and plans nothing", async () => {
    raw.exec('CREATE TABLE "sct_legacy" ("id" serial PRIMARY KEY NOT NULL, "name" text)')
    const tables = { sct_legacy: { id: serial().primaryKey(), name: text() } }
    const db = sumak({
      dialect: liveSqliteDialect(),
      driver: betterSqlite3Driver(raw),
      schema: defineSchema({ tables }),
    })

    const live = await readLiveSchema(db, tables)
    expect(planMigration(db, live.before, tables).steps).toEqual([])
    expect(live.warnings).toHaveLength(1)
    expect(live.warnings[0]).toContain("sct_legacy.id")
    expect(live.warnings[0]).toContain("SQLite cannot alter a column type")
  })
})
