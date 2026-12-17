import type { Dialect } from "../../../src/dialect/types.ts"
import type { Driver } from "../../../src/driver/types.ts"
import { readLiveSchema } from "../../../src/migrate/live.ts"
import { applyMigration, planMigration } from "../../../src/migrate/runner.ts"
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
} from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { sumak } from "../../../src/sumak.ts"

export const typeTables = {
  st_serial: { id: serial().primaryKey(), label: varchar(20).notNull() },
  st_bigserial: { id: bigserial().primaryKey(), label: varchar(20).notNull() },
  st_types: {
    id: integer().primaryKey(),
    c_smallint: smallint().notNull(),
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
    c_nullable: text(),
  },
  st_keyed: {
    id: integer().primaryKey(),
    code: varchar(40).notNull().unique(),
  },
}

const INSTANT = new Date("2024-05-06T07:08:09.000Z")

const typeRow = (id: number) => ({
  id,
  c_smallint: 7,
  c_bigint: 123456789012,
  c_text: "héllo ✓",
  c_varchar: "ünï ✓",
  c_char: "abc",
  c_timestamp: INSTANT,
  c_timestamptz: INSTANT,
  c_date: "2024-05-06",
  c_time: "07:08:09",
  c_uuid: "123e4567-e89b-12d3-a456-426614174000",
  c_json: '{"a":1}',
  c_jsonb: '{"b":[1,2]}',
  c_numeric: "12.34",
  c_real: 1.5,
  c_double: 2.25,
  c_bytea: (globalThis as unknown as { Buffer: { from(a: number[]): unknown } }).Buffer.from([
    1, 2, 3,
  ]),
})

type Cell = Date | string | number | boolean | Record<string, unknown> | Uint8Array | null

const ymd = (v: Cell, dialect: string): string => {
  if (typeof v === "string") return v.slice(0, 10)
  const d = v as Date
  if (dialect === "mysql") {
    const p = (n: number) => String(n).padStart(2, "0")
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
  }
  return d.toISOString().slice(0, 10)
}

const hms = (v: Cell): string =>
  typeof v === "string" ? v.slice(0, 8) : (v as Date).toISOString().slice(11, 19)

const parsed = (v: Cell): unknown => (typeof v === "string" ? JSON.parse(v) : v)

export interface TypesOutcome {
  serials: number[]
  bigserials: number[]
  row: Record<string, unknown>
  plan: readonly string[]
  warnings: readonly string[]
  removals: readonly string[]
}

export async function runAllTypes(
  dialect: Dialect,
  driver: Driver,
  drop: () => Promise<void>,
): Promise<TypesOutcome> {
  const name = dialect.name
  const db = sumak({ dialect, driver, schema: defineSchema({ tables: typeTables }) })
  await drop()
  await applyMigration(db, {}, typeTables, { transaction: false })

  const insert = (table: string, values: object) =>
    (db.insertInto(table as "st_types") as any).values(values).exec()
  await insert("st_serial", { label: "a" })
  await insert("st_serial", { label: "b" })
  await insert("st_bigserial", { label: "a" })
  await insert("st_bigserial", { label: "b" })
  await insert("st_types", typeRow(1))
  await insert("st_keyed", { id: 1, code: "x" })

  const ids = async (table: string): Promise<number[]> =>
    (
      (await (db.selectFrom(table as "st_types") as any).select("id").many()) as { id: unknown }[]
    ).map((r) => Number(r.id))
  const [serials, bigserials] = [await ids("st_serial"), await ids("st_bigserial")]
  const [stored] = (await (db.selectFrom("st_types") as any).selectAll().many()) as Record<
    string,
    Cell
  >[]
  const r = stored!
  const row = {
    c_smallint: Number(r.c_smallint),
    c_bigint: Number(r.c_bigint),
    c_text: r.c_text,
    c_varchar: r.c_varchar,
    c_char: r.c_char,
    c_boolean: Boolean(r.c_boolean),
    c_timestamp: (r.c_timestamp as Date).getTime(),
    c_timestamptz: (r.c_timestamptz as Date).getTime(),
    c_date: ymd(r.c_date!, name),
    c_time: hms(r.c_time!),
    c_uuid: String(r.c_uuid).toLowerCase(),
    c_json: parsed(r.c_json!),
    c_jsonb: parsed(r.c_jsonb!),
    c_numeric: Number(r.c_numeric),
    c_real: Number(r.c_real),
    c_double: Number(r.c_double),
    c_bytea: Array.from(r.c_bytea as Uint8Array),
    c_nullable: r.c_nullable,
  }

  const live = await readLiveSchema(db, typeTables)
  const steps = planMigration(db, live.before, typeTables).steps.map((s) => s.sql)
  return {
    serials,
    bigserials,
    row,
    plan: steps,
    warnings: live.warnings,
    removals: live.removals,
  }
}

export const expectedRow = {
  c_smallint: 7,
  c_bigint: 123456789012,
  c_text: "héllo ✓",
  c_varchar: "ünï ✓",
  c_char: "abc",
  c_boolean: true,
  c_timestamp: INSTANT.getTime(),
  c_timestamptz: INSTANT.getTime(),
  c_date: "2024-05-06",
  c_time: "07:08:09",
  c_uuid: "123e4567-e89b-12d3-a456-426614174000",
  c_json: { a: 1 },
  c_jsonb: { b: [1, 2] },
  c_numeric: 12.34,
  c_real: 1.5,
  c_double: 2.25,
  c_bytea: [1, 2, 3],
  c_nullable: null,
}
