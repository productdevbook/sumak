import type { PGlite } from "@electric-sql/pglite"
import { beforeEach, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { IdentifierTooLongError, ParameterLimitError } from "../../src/errors.ts"
import { readLiveSchema } from "../../src/migrate/live.ts"
import { planMigration } from "../../src/migrate/runner.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { columnConstraintName } from "../../src/utils/constraint-name.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

let pg: PGlite

beforeEach(async () => {
  pg = await sharedPglite()
})

const bytes = (text: string) => new TextEncoder().encode(text).length

const planFor = async (tables: Record<string, any>) => {
  const schema = defineSchema({ tables })
  const db = sumak({ dialect: pgDialect(), driver: pgliteDriver(pg), schema })
  const live = await readLiveSchema(db, schema)
  return planMigration(db, live.before, schema).steps.map((s) => s.sql)
}

describe("a live database made by an older sumak plans no steps", () => {
  const table = "ln_accounts_with_a_rather_long_table_name"
  const column = "email_address_with_a_long_column_name"
  const tables = {
    lnAccounts: {
      id: serial().primaryKey(),
      emailAddress: text().name(column).unique(),
    },
  }
  const namedTables = { [table]: tables.lnAccounts }
  const unique = columnConstraintName(table, column, "unique")
  const whole = `${table}_${column}_key`

  beforeEach(async () => {
    await pg.exec(`DROP TABLE IF EXISTS ${table}`)
  })

  it("keeps the name of an ASCII name as 0.3 made it", async () => {
    expect(whole.length).toBeGreaterThan(63)
    expect(unique).toMatch(/_[0-9a-f]{8}$/)
    await pg.exec(
      `CREATE TABLE ${table} (id serial PRIMARY KEY NOT NULL, ${column} text CONSTRAINT "${unique}" UNIQUE)`,
    )
    expect(await planFor(namedTables)).toEqual([])
  })

  it("accepts the name PostgreSQL cut itself", async () => {
    await pg.exec(
      `CREATE TABLE ${table} (id serial PRIMARY KEY NOT NULL, ${column} text CONSTRAINT "${whole}" UNIQUE)`,
    )
    const cut = (
      await pg.query<{ conname: string }>(
        "SELECT conname FROM pg_constraint WHERE conrelid = $1::regclass AND contype = 'u'",
        [table],
      )
    ).rows[0]!.conname
    expect(cut).toBe(whole.slice(0, 63))
    expect(cut).not.toBe(unique)
    expect(await planFor(namedTables)).toEqual([])
  })

  it("accepts a name PostgreSQL left to its own default", async () => {
    await pg.exec(`CREATE TABLE ${table} (id serial PRIMARY KEY NOT NULL, ${column} text UNIQUE)`)
    expect(await planFor(namedTables)).toEqual([])
  })

  it("accepts the whole name of a non-ASCII table that 0.3 kept and PostgreSQL cut", async () => {
    const turkish = "ln_çalışanların_özlük_bilgi"
    const wide = "doğum_tarihi_ve_yeri_yazılı"
    const old = `${turkish}_${wide}_key`
    expect(old.length).toBeLessThanOrEqual(63)
    expect(bytes(old)).toBeGreaterThan(63)
    const fresh = columnConstraintName(turkish, wide, "unique")
    expect(bytes(fresh)).toBeLessThanOrEqual(63)
    expect(fresh).not.toBe(old)
    await pg.exec(`DROP TABLE IF EXISTS "${turkish}"`)
    await pg.exec(
      `CREATE TABLE "${turkish}" (id serial PRIMARY KEY NOT NULL, "${wide}" text CONSTRAINT "${old}" UNIQUE)`,
    )
    const tables = { [turkish]: { id: serial().primaryKey(), born: text().name(wide).unique() } }
    expect(await planFor(tables)).toEqual([])
    await pg.exec(`DROP TABLE "${turkish}"`)
  })

  it("names a new column constraint by the byte rule", async () => {
    await pg.exec(`CREATE TABLE ${table} (id serial PRIMARY KEY NOT NULL)`)
    const steps = await planFor(namedTables)
    expect(steps).toHaveLength(1)
    expect(steps[0]).toContain(`ADD COLUMN`)
    const name = /CONSTRAINT "([^"]+)"/.exec(steps[0]!)?.[1] ?? unique
    expect(bytes(name)).toBeLessThanOrEqual(63)
  })
})

describe("the limits agree with PostgreSQL", () => {
  const schema = defineSchema({
    tables: { ln_events: { id: serial().primaryKey(), kind: text().name("event_kind") } },
  })
  const real = async () => {
    const live = sumak({ dialect: pgDialect(), driver: pgliteDriver(pg), schema })
    await pg.exec("CREATE TABLE IF NOT EXISTS ln_events (id serial PRIMARY KEY, event_kind text)")
    return live
  }

  it("runs a statement of 65535 parameters and refuses one of 65536 before sending it", async () => {
    const live = await real()
    const ids = (n: number) => Array.from({ length: n }, (_, i) => i)
    const run = (n: number) =>
      live
        .selectFrom("ln_events")
        .select("id")
        .where(({ ln_events }) => ln_events.id.in(ids(n)))
    await expect(run(65535).many()).resolves.toEqual([])
    await expect(run(65536).many()).rejects.toBeInstanceOf(ParameterLimitError)
    await expect(
      pg.query(`SELECT 1 WHERE 1 IN (${ids(65536).map((i) => "$" + (i + 1))})`, ids(65536)),
    ).rejects.toThrow(/65536/)
  })

  it("refuses the name PostgreSQL would cut, which stays 63 bytes on the server", async () => {
    const live = await real()
    const ok = "a".repeat(63)
    const rows = await live
      .selectFrom("ln_events")
      .select(({ ln_events }) => ({ [ok]: ln_events.id }))
      .many()
    expect(rows).toEqual([])
    const server = await pg.query(`SELECT 1 AS "${"a".repeat(64)}"`)
    expect(server.fields[0]!.name).toBe(ok)
    expect(() =>
      live
        .selectFrom("ln_events")
        .select(({ ln_events }) => ({ ["a".repeat(64)]: ln_events.id }))
        .toSQL(),
    ).toThrow(IdentifierTooLongError)
  })
})
