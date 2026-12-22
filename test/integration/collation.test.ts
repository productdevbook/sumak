import type { PGlite } from "@electric-sql/pglite"
import { beforeEach, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { generateSchemaCode } from "../../src/introspect/generate.ts"
import { introspectPg } from "../../src/introspect/pg.ts"
import { readLiveSchema } from "../../src/migrate/live.ts"
import { planMigration, runPlan } from "../../src/migrate/runner.ts"
import { text, varchar } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

let pg: PGlite

beforeEach(async () => {
  pg = await sharedPglite()
})

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const plan = async (tables: Record<string, any>) => {
  const schema = defineSchema({ tables })
  const db = sumak({ dialect: pgDialect(), driver: pgliteDriver(pg), schema })
  const live = await readLiveSchema(db, schema)
  const found = planMigration(db, live.before, schema)
  return { db, found, warnings: live.warnings, steps: found.steps.map((s) => s.sql) }
}
const push = async (tables: Parameters<typeof plan>[0]): Promise<void> => {
  const { db, found } = await plan(tables)
  await runPlan(db, found)
}
const collation = async (): Promise<unknown> =>
  (
    await pg.query<{ collation_name: string | null }>(
      "SELECT collation_name FROM information_schema.columns WHERE table_name = 'co_t' AND column_name = 'a'",
    )
  ).rows[0]!.collation_name

describe("a column collation on PostgreSQL", () => {
  it("is created, sorts by it and gives no plan again", async () => {
    const tables = { co_t: { a: text().collate("C") } }
    await push(tables)
    await pg.exec("INSERT INTO co_t VALUES ('b'), ('B'), ('a')")
    const { db, steps, warnings } = await plan(tables)
    expect(await db.selectFrom("co_t").select("a").orderBy("a").many()).toEqual([
      { a: "B" },
      { a: "a" },
      { a: "b" },
    ])
    expect(steps).toEqual([])
    expect(warnings).toEqual([])
  })

  it("is changed, and taken back by its name", async () => {
    await pg.exec("CREATE TABLE co_t (a text)")
    const next = { co_t: { a: text().collate("C") } }
    expect((await plan(next)).steps).toEqual([
      'ALTER TABLE "co_t" ALTER COLUMN "a" SET DATA TYPE text COLLATE "C"',
    ])
    await push(next)
    expect(await collation()).toBe("C")
    await push({ co_t: { a: text().collate("default") } })
    expect(await collation()).toBeNull()
    expect((await plan({ co_t: { a: text() } })).warnings).toEqual([])
  })

  it("stays when the schema does not say it, also through a new type", async () => {
    await pg.exec('CREATE TABLE co_t (a varchar(10) COLLATE "C")')
    const same = await plan({ co_t: { a: varchar(10) } })
    expect(same.steps).toEqual([])
    expect(same.warnings).toEqual([
      'co_t.a has the collation C, which the schema does not say; it stays so. Declare .collate("C") to keep it in the schema, or .collate("default") to change it',
    ])
    const wider = { co_t: { a: varchar(20) } }
    expect((await plan(wider)).steps).toEqual([
      'ALTER TABLE "co_t" ALTER COLUMN "a" SET DATA TYPE varchar(20) COLLATE "C"',
    ])
    await push(wider)
    expect(await collation()).toBe("C")
  })

  it("is read by introspection", async () => {
    await pg.exec('CREATE TABLE co_t (a text COLLATE "C" NOT NULL, b text, c text[] COLLATE "C")')
    const code = generateSchemaCode(await introspectPg(pgliteDriver(pg)))
    expect(code).toContain('a: text().collate("C").notNull(),')
    expect(code).toContain("b: text(),")
    expect(code).toContain('c: text().collate("C").array(),')
  })
})
