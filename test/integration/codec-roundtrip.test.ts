import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import type { Driver } from "../../src/driver/types.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { ResultDecodeError } from "../../src/errors.ts"
import { applyMigration } from "../../src/migrate/runner.ts"
import { count, jsonAgg } from "../../src/pg.ts"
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
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

const AT = new Date("2024-05-06T07:08:09.123Z")
const BIG = 9007199254740993n

const tables = {
  rt: {
    id: serial().primaryKey(),
    c_smallint: smallint(),
    c_integer: integer(),
    c_bigint: bigint(),
    c_bigint_number: bigint({ mode: "number" }),
    c_text: text(),
    c_varchar: varchar(50),
    c_char: char(3),
    c_boolean: boolean(),
    c_timestamp: timestamp(),
    c_timestamptz: timestamptz(),
    c_date: date(),
    c_time: time(),
    c_uuid: uuid(),
    c_json: json<{ a: number[] }>(),
    c_jsonb: jsonb<{ b: string }>(),
    c_numeric: numeric(10, 2),
    c_numeric_number: numeric({ mode: "number" }),
    c_real: real(),
    c_double: doublePrecision(),
    c_bytea: bytea(),
  },
  big: { id: bigserial().primaryKey(), n: bigint() },
}

const values = {
  c_smallint: 7,
  c_integer: 42,
  c_bigint: BIG,
  c_bigint_number: 12345,
  c_text: "héllo ✓",
  c_varchar: "ünï",
  c_char: "abc",
  c_boolean: true,
  c_timestamp: AT,
  c_timestamptz: AT,
  c_date: "2024-05-06",
  c_time: "07:08:09",
  c_uuid: "123e4567-e89b-12d3-a456-426614174000",
  c_json: { a: [1, 2] },
  c_jsonb: { b: "x" },
  c_numeric: "12.34",
  c_numeric_number: 2.5,
  c_real: 1.5,
  c_double: 2.25,
  c_bytea: new Uint8Array([1, 2, 3]),
}

type Raw = BetterSqlite3Database & { close(): void; exec(sql: string): void }
const Database = (await import("better-sqlite3" as any)).default as new (path: string) => Raw

let sqlite: Raw | undefined
const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process!.env!
const zone = env.TZ

beforeEach(() => {
  sqlite = new Database(":memory:")
})

afterEach(() => {
  sqlite?.close()
  if (zone === undefined) delete env.TZ
  else env.TZ = zone
})

const make = async (name: "pg" | "sqlite") => {
  const dialect: Dialect = name === "pg" ? pgDialect() : liveSqliteDialect()
  const driver: Driver =
    name === "pg" ? pgliteDriver(await sharedPglite()) : betterSqlite3Driver(sqlite!)
  const db = sumak({ dialect: dialect as never, driver, schema: defineSchema({ tables }) }) as any
  await applyMigration(db, {}, tables)
  return db
}

describe.each(["pg", "sqlite"] as const)("every column factory round-trips on %s", (name) => {
  it("returns the runtime type each column declares", async () => {
    const db = await make(name)
    await db.insertInto("rt").values(values).exec()
    const row = await db.selectFrom("rt").selectAll().one()
    expect(row).toMatchObject({
      c_smallint: 7,
      c_integer: 42,
      c_bigint: BIG,
      c_bigint_number: 12345,
      c_text: "héllo ✓",
      c_varchar: "ünï",
      c_char: "abc",
      c_boolean: true,
      c_timestamp: AT,
      c_timestamptz: AT,
      c_date: "2024-05-06",
      c_time: "07:08:09",
      c_uuid: "123e4567-e89b-12d3-a456-426614174000",
      c_json: { a: [1, 2] },
      c_jsonb: { b: "x" },
      c_numeric: "12.34",
      c_numeric_number: 2.5,
      c_real: 1.5,
      c_double: 2.25,
    })
    expect(typeof row.c_boolean).toBe("boolean")
    expect(row.c_timestamp).toBeInstanceOf(Date)
    expect(typeof row.c_bigint).toBe("bigint")
    expect(typeof row.c_bigint_number).toBe("number")
    expect(typeof row.c_numeric).toBe("string")
    expect(typeof row.c_numeric_number).toBe("number")
    expect(typeof row.c_json).toBe("object")
    expect(typeof row.c_date).toBe("string")
    expect(Array.from(row.c_bytea as Uint8Array)).toEqual([1, 2, 3])
  })

  it("returns a null column as null, whatever its codec", async () => {
    const db = await make(name)
    await db.insertInto("rt").values({ c_text: "x" }).exec()
    const row = await db.selectFrom("rt").selectAll().one()
    for (const [key, value] of Object.entries(row)) {
      if (key !== "id" && key !== "c_text") expect([key, value]).toEqual([key, null])
    }
  })

  it("keeps a bigint beyond 2^53 whole: writing, comparing and reading", async () => {
    const db = await make(name)
    await db
      .insertInto("big")
      .values([{ n: BIG }, { n: 5n }])
      .exec()
    const hit = await db
      .selectFrom("big")
      .select("n")
      .where(({ big }: any) => big.n.eq(BIG))
      .many()
    expect(hit).toEqual([{ n: BIG }])
    const all = await db.selectFrom("big").select("id", "n").orderBy("id").many()
    expect(all).toEqual([
      { id: 1n, n: BIG },
      { id: 2n, n: 5n },
    ])
  })

  it("throws past 2^53 for a bigint in number mode, naming the column", async () => {
    const db = await make(name)
    await db.insertInto("rt").values({ c_bigint_number: BIG }).exec()
    const failure = await db
      .selectFrom("rt")
      .select("c_bigint_number")
      .one()
      .catch((e: unknown) => e)
    expect(failure).toBeInstanceOf(ResultDecodeError)
    expect(failure.column).toBe("c_bigint_number")
    expect(failure.table).toBe("rt")
  })

  it("filters by a boolean, a Date and a date string", async () => {
    const db = await make(name)
    await db.insertInto("rt").values(values).exec()
    const rows = await db
      .selectFrom("rt")
      .select("id")
      .where(({ rt }: any) => rt.c_boolean.eq(true))
      .where(({ rt }: any) => rt.c_timestamp.gte(new Date(AT.getTime() - 1)))
      .where(({ rt }: any) => rt.c_timestamptz.eq(AT))
      .where(({ rt }: any) => rt.c_date.eq("2024-05-06"))
      .many()
    expect(rows).toEqual([{ id: 1 }])
  })

  it("does not depend on the process time zone", async () => {
    env.TZ = "Europe/Istanbul"
    const db = await make(name)
    await db.insertInto("rt").values(values).exec()
    const row = await db.selectFrom("rt").select("c_timestamp", "c_timestamptz", "c_date").one()
    expect(row).toEqual({ c_timestamp: AT, c_timestamptz: AT, c_date: "2024-05-06" })
  })

  it("gives count() as a number", async () => {
    const db = await make(name)
    await db
      .insertInto("rt")
      .values([{ c_text: "a" }, { c_text: "b" }, { c_text: "c" }])
      .exec()
    const row = await db.selectFrom("rt").select({ n: count() }).one()
    expect(row).toEqual({ n: 3 })
  })
})

describe("jsonAgg on PGlite", () => {
  it("returns an array", async () => {
    const db = await make("pg")
    await db
      .insertInto("rt")
      .values([{ c_text: "a" }, { c_text: "b" }])
      .exec()
    const row = await db
      .selectFrom("rt")
      .select(({ rt }: any) => ({ tags: jsonAgg(rt.c_text) }))
      .one()
    expect([...row.tags].sort()).toEqual(["a", "b"])
  })
})

describe("a JSON column holds the value it was given", () => {
  it.each(["pg", "sqlite"] as const)("on %s", async (name) => {
    const db = await make(name)
    const docs = ["123", "hi", '{"a":1}', 5, true, [1, "2"], { a: "x" }]
    for (const doc of docs) await db.insertInto("rt").values({ c_json: doc, c_jsonb: doc }).exec()
    const rows = await db.selectFrom("rt").select("c_json", "c_jsonb").orderBy("id").many()
    expect(rows).toEqual(docs.map((doc) => ({ c_json: doc, c_jsonb: doc })))
  })
})
