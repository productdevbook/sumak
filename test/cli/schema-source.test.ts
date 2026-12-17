import { describe, expect, it } from "vitest"

import type { SumakConfig } from "../../src/cli/config.ts"
import { CliError } from "../../src/cli/errors.ts"
import { resolveSchema } from "../../src/cli/schema-source.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import type { Driver } from "../../src/driver/types.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

const driver: Driver = {
  async query() {
    return []
  },
  async execute() {
    return { affected: 0 }
  },
}

const tables = { ss_users: { id: serial().primaryKey(), name: text().notNull() } }

const resolve = (schema: SumakConfig["schema"]) =>
  resolveSchema({ dialect: "pg", driver: () => driver, schema }, driver)

describe("resolveSchema", () => {
  it("passes a defineSchema() value through whole, enums and all", async () => {
    const schema = defineSchema({ tables, enums: { ss_role: ["a", "b"] } })
    const { desired, db } = await resolve(() => schema)
    expect(desired).toBe(schema)
    expect(
      db.compileDDL({ type: "create_type_enum", name: "ss_role", values: ["a"] }).sql,
    ).toContain("CREATE TYPE")
  })

  it("takes the tables of a { tables } object", async () => {
    const { desired, db } = await resolve(() => ({ tables }))
    expect(desired).toBe(tables)
    expect(db.dialectName()).toBe("pg")
    expect(db.driverOrNull()).toBe(driver)
  })

  it("keeps the schema a sumak({ schema }) instance was built from", async () => {
    const schema = defineSchema({ tables, enums: { ss_role: ["a", "b"] } })
    const instance = sumak({ dialect: pgDialect(), schema })
    const { desired } = await resolve(() => instance)
    expect(desired).toBe(schema)
  })

  it("takes the tables of a sumak({ tables }) instance", async () => {
    const instance = sumak({ dialect: pgDialect(), tables })
    const { desired, db } = await resolve(() => instance)
    expect(Object.keys(desired)).toEqual(["ss_users"])
    expect(db.driverOrNull()).toBe(driver)
  })

  it("accepts a promise", async () => {
    const { desired } = await resolve(async () => ({ tables }))
    expect(desired).toBe(tables)
  })

  it("rejects anything else with a CliError", async () => {
    await expect(resolve(() => ({}) as never)).rejects.toBeInstanceOf(CliError)
    await expect(resolve(() => null as never)).rejects.toBeInstanceOf(CliError)
  })
})
