import { describe, expect, it } from "vitest"

import type { CliConfig } from "../../src/cli/config.ts"
import { CliError } from "../../src/cli/errors.ts"
import { resolveSchema } from "../../src/cli/schema-source.ts"
import { compileDDL } from "../../src/ddl.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import type { Driver } from "../../src/driver/types.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { mockDriver } from "../helpers/driver.ts"

const driver: Driver = mockDriver("pg", {
  async query() {
    return []
  },
  async execute() {
    return { affected: 0 }
  },
})

const tables = { ss_users: { id: serial().primaryKey(), name: text().notNull() } }

const resolve = (schema: CliConfig["schema"]) =>
  resolveSchema({ dialect: "pg", driver: () => driver, schema }, driver)

describe("resolveSchema", () => {
  it("passes a defineSchema() value through whole, enums and all", async () => {
    const schema = defineSchema({ tables, enums: { ss_role: ["a", "b"] } })
    const { desired, db } = await resolve(() => schema)
    expect(desired).toBe(schema)
    expect(
      compileDDL(db, { type: "create_type_enum", name: "ss_role", values: ["a"] }).sql,
    ).toContain("CREATE TYPE")
    expect(db.dialectName()).toBe("pg")
    expect(db.driverOrNull()).toBe(driver)
  })

  it("keeps the schema a sumak({ schema }) instance was built from", async () => {
    const schema = defineSchema({ tables, enums: { ss_role: ["a", "b"] } })
    const instance = sumak({ dialect: pgDialect(), schema })
    const { desired, db } = await resolve(() => instance)
    expect(desired).toBe(schema)
    expect(db.definition).toBe(schema)
    expect(db.driverOrNull()).toBe(driver)
  })

  it("keeps the version and the flavor of the instance's dialect", async () => {
    const schema = defineSchema({ tables })
    const instance = sumak({
      dialect: mysqlDialect({ flavor: "mariadb", version: "11.4" }),
      schema,
    })
    const mysql = mockDriver("mysql", { query: driver.query, execute: driver.execute })
    const { db } = await resolveSchema(
      { dialect: "mysql", driver: () => mysql, schema: () => instance },
      mysql,
    )
    expect(db.dialect.flavor).toBe("mariadb")
    expect(db.dialect.version).toMatchObject({ major: 11, minor: 4 })
  })

  it("refuses an instance for another database than the config names", async () => {
    const instance = sumak({ dialect: mysqlDialect(), schema: defineSchema({ tables }) })
    await expect(resolve(() => instance)).rejects.toThrow(
      'schema() returned a sumak() instance for mysql, but the config says dialect: "pg".',
    )
  })

  it("accepts a promise", async () => {
    const schema = defineSchema({ tables })
    const { desired } = await resolve(async () => schema)
    expect(desired).toBe(schema)
  })

  it("rejects a bare { tables } object: the schema is a defineSchema() value", async () => {
    await expect(resolve(() => ({ tables }) as never)).rejects.toBeInstanceOf(CliError)
  })

  it("rejects anything else with a CliError", async () => {
    await expect(resolve(() => ({}) as never)).rejects.toBeInstanceOf(CliError)
    await expect(resolve(() => null as never)).rejects.toBeInstanceOf(CliError)
  })
})
