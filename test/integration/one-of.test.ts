import { PGlite } from "@electric-sql/pglite"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { generateSchemaCode, introspectPg } from "../../src/introspect/index.ts"
import { readLiveSchema } from "../../src/migrate/live.ts"
import { applyMigration, planMigration } from "../../src/migrate/runner.ts"
import { integer, text, varchar } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { pgliteDriver } from "./pglite-driver.ts"

const make = (values: [string, ...string[]]) =>
  defineSchema({
    casing: "snake_case",
    tables: {
      one_ofs: {
        id: integer().primaryKey(),
        stateName: text().oneOf(values).notNull(),
        kindCode: varchar(8).oneOf(["x%", "y_z"]),
      },
    },
  })

let pg: PGlite
beforeAll(() => {
  pg = new PGlite()
})
afterAll(async () => {
  await pg.close()
})

describe("oneOf on PostgreSQL", () => {
  const first = make(["draft", "it's", "a\\b", "50%"])
  const db = () => sumak({ dialect: pgDialect(), schema: first, driver: pgliteDriver(pg) })

  it("the database enforces the list, quotes and backslashes included", async () => {
    await applyMigration(db(), {}, first)
    await pg.query("INSERT INTO one_ofs (id, state_name) VALUES (1, $1), (2, $2), (3, $3)", [
      "it's",
      "a\\b",
      "50%",
    ])
    await expect(
      pg.query("INSERT INTO one_ofs (id, state_name) VALUES (4, 'gone')"),
    ).rejects.toThrow(/one_ofs_state_name_check/)
    await expect(
      pg.query("INSERT INTO one_ofs (id, state_name, kind_code) VALUES (5, 'draft', 'xx')"),
    ).rejects.toThrow(/one_ofs_kind_code_check/)
  })

  it("a live read plans no step, and the code generated from it holds the lists", async () => {
    const live = await readLiveSchema(db(), first)
    expect(planMigration(db(), live.before, first).steps).toEqual([])
    const code = generateSchemaCode(await introspectPg(pgliteDriver(pg)))
    expect(code).toContain('stateName: text().oneOf(["draft","it\'s","a\\\\b","50%"]).notNull(),')
    expect(code).toContain('kindCode: varchar(8).oneOf(["x%","y_z"]),')
    expect(code).not.toContain("_check")
  })

  it("adding a value is a drop and an add that is not destructive, then stable", async () => {
    const next = make(["draft", "it's", "a\\b", "50%", "shipped"])
    const live = await readLiveSchema(db(), next)
    const plan = planMigration(db(), live.before, next)
    expect(plan.steps).toHaveLength(2)
    expect(plan.hasDestructiveSteps).toBe(false)
    await applyMigration(db(), live.before, next)
    await pg.query("INSERT INTO one_ofs (id, state_name) VALUES (9, 'shipped')")
    const again = await readLiveSchema(db(), next)
    expect(planMigration(db(), again.before, next).steps).toEqual([])
  })
})
