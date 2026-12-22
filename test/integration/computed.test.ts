import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Driver } from "../../src/driver/types.ts"
import type { BetterSqlite3Database } from "../../src/drivers/better-sqlite3.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { withComputed } from "../../src/index.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { COPY_CASES, GROUP_CASES, GROUP_TABLE } from "./computed-group-cases.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

type Raw = BetterSqlite3Database & { close(): void }
const Database = (await import("better-sqlite3" as any)).default as new (path: string) => Raw

const schema = withComputed(
  defineSchema({
    tables: {
      people: { id: integer().primaryKey(), first: text().notNull(), last: text().notNull() },
    },
  }),
  { people: ({ people }) => ({ full: sql<string>`${people.first} || ' ' || ${people.last}` }) },
)

const sqlite = new Database(":memory:")
afterAll(() => sqlite.close())

describe.each([
  ["PGlite", pgDialect(), async (): Promise<Driver> => pgliteDriver(await sharedPglite())],
  ["better-sqlite3", sqliteDialect(), async (): Promise<Driver> => betterSqlite3Driver(sqlite)],
] as const)("a computed field on %s", (_name, dialect, open) => {
  const connect = (driver: Driver) => sumak<typeof schema>({ dialect, schema, driver })
  let db: ReturnType<typeof connect>
  let driver: Driver

  beforeAll(async () => {
    driver = await open()
    db = connect(driver)
    for (const statement of GROUP_TABLE) await driver.execute(statement, [])
    await db.raw`CREATE TABLE people (id integer PRIMARY KEY, first text NOT NULL, last text NOT NULL)`.exec()
    await db
      .insertInto("people")
      .values([
        { id: 1, first: "Grace", last: "Hopper" },
        { id: 2, first: "Ada", last: "Lovelace" },
        { id: 3, first: "Ada", last: "Lovelace" },
      ])
      .exec()
  })

  it.each(Object.entries({ ...GROUP_CASES, ...COPY_CASES }))("GROUP BY: %s", (_case, run) =>
    run({ dialect, driver }),
  )

  it("selects, filters, orders and groups", async () => {
    expect(
      await db.selectFrom("people").select("id", "full").orderBy("full").orderBy("id").many(),
    ).toEqual([
      { id: 2, full: "Ada Lovelace" },
      { id: 3, full: "Ada Lovelace" },
      { id: 1, full: "Grace Hopper" },
    ])
    expect(
      await db
        .selectFrom("people")
        .select("id")
        .where(({ people }) => people.full.eq("Grace Hopper"))
        .orderBy("full", "DESC")
        .many(),
    ).toEqual([{ id: 1 }])
    expect(
      await db.selectFrom("people").select("full").groupBy("full").orderBy("full").many(),
    ).toEqual([{ full: "Ada Lovelace" }, { full: "Grace Hopper" }])
    expect(await db.selectFrom("people").selectAll().orderBy("id").first()).toEqual({
      id: 1,
      first: "Grace",
      last: "Hopper",
    })
  })
})
