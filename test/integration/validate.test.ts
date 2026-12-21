import Database from "better-sqlite3"
import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { applyMigration } from "../../src/migrate/runner.ts"
import {
  bigint,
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
import { insertSchema, selectSchema } from "../../src/validate.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

const schema = defineSchema({
  tables: {
    every_type: {
      id: serial().primaryKey(),
      c_smallint: smallint(),
      c_integer: integer(),
      c_bigint: bigint(),
      c_bigint_number: bigint({ mode: "number" }),
      c_text: text(),
      c_enum: text().oneOf(["a", "b"]),
      c_varchar: varchar(5),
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
      c_real: real(),
      c_double: doublePrecision(),
      c_bytea: bytea(),
    },
  },
})

const row = {
  c_smallint: 7,
  c_integer: 42,
  c_bigint: 9007199254740993n,
  c_bigint_number: 12345,
  c_text: "text",
  c_enum: "a" as const,
  c_varchar: "ünï✓😀",
  c_char: "abc",
  c_boolean: true,
  c_timestamp: new Date("2024-05-06T07:08:09.123Z"),
  c_timestamptz: new Date("2024-05-06T07:08:09.123Z"),
  c_date: "2024-05-06",
  c_time: "07:08:09",
  c_uuid: "0189d3c5-7a4b-7c3d-8e2f-1a2b3c4d5e6f",
  c_json: { a: [1] },
  c_jsonb: { b: "x" },
  c_numeric: "12.50",
  c_real: 1.5,
  c_double: 2.25,
  c_bytea: new Uint8Array([1, 2, 3]),
}

async function open(name: "pg" | "sqlite") {
  const db =
    name === "pg"
      ? sumak({ dialect: pgDialect(), schema, driver: pgliteDriver(await sharedPglite()) })
      : (sumak({
          dialect: sqliteDialect(),
          schema,
          driver: betterSqlite3Driver(new Database(":memory:") as unknown as BetterSqlite3Database),
        }) as unknown as ReturnType<typeof pg>)
  await applyMigration(db, {}, schema)
  return db
}

const pg = () => sumak({ dialect: pgDialect(), schema })

describe.each(["pg", "sqlite"] as const)("rows of a real database on %s", (name) => {
  it("pass selectSchema for every column type, and the insert passes insertSchema", async () => {
    const db = await open(name)
    expect(insertSchema(schema, "every_type")["~standard"].validate(row).issues).toBeUndefined()
    await db.insertInto("every_type").values(row).exec()
    await db.insertInto("every_type").values({ c_integer: null }).exec()
    const rows = await db
      .selectFrom("every_type")
      .selectAll()
      .orderBy("id")
      .validateWith(selectSchema(schema, "every_type"))
      .many()
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ id: 1, c_bigint: 9007199254740993n, c_enum: "a" })
    expect(rows[1]!.c_text).toBeNull()
  })
})
