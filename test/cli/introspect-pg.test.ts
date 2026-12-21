import type { PGlite } from "@electric-sql/pglite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { introspectCommand } from "../../src/cli/commands/introspect.ts"
import type { CliConfig } from "../../src/cli/config.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { pgliteDriver } from "../integration/pglite-driver.ts"
import { sharedPglite } from "../integration/shared-pglite.ts"

let pg: PGlite
let stdout: string
let stderr: string

beforeEach(async () => {
  pg = await sharedPglite()
  vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string) => {
    stdout += chunk
    return true
  }) as typeof process.stdout.write)
  vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string) => {
    stderr += chunk
    return true
  }) as typeof process.stderr.write)
})

afterEach(() => {
  vi.restoreAllMocks()
})

const introspect = async (options: CliConfig["introspect"] = {}): Promise<string> => {
  stdout = ""
  stderr = ""
  await introspectCommand(
    {
      dialect: "pg",
      driver: () => pgliteDriver(pg),
      schema: () => defineSchema({ tables: {} }),
      introspect: options,
    },
    { flags: { print: true }, positional: [] },
  )
  return stdout
}

describe("sumak introspect on PostgreSQL", () => {
  it("writes the types of JSON columns and the column comments, the same way every time", async () => {
    await pg.exec(`
      CREATE TABLE users (id integer PRIMARY KEY, preferences jsonb NOT NULL, full_name text);
      COMMENT ON COLUMN users.full_name IS E'As shown\\nto others';
    `)
    const options = { types: { "users.preferences": "UserPreferences from ./types" } }
    const code = await introspect(options)
    expect(code).toContain('import type { UserPreferences } from "./types"')
    expect(code).toContain("preferences: jsonb<UserPreferences>().notNull(),")
    expect(code).toContain("* As shown\n")
    expect(code).toContain('fullName: text().comment("As shown\\nto others"),')
    expect(stderr).toBe("")
    expect(await introspect(options)).toBe(code)
  })

  it("warns about what it leaves out or reads as a customType", async () => {
    await pg.exec("CREATE TABLE prices (amount money)")
    await introspect()
    expect(stderr).toBe(
      'warning: column "prices.amount" has the type money, which no column factory prints; it is a customType\n',
    )
  })

  it("reads the namespaces introspect.schemas selects", async () => {
    await pg.exec(`
      CREATE SCHEMA svc_a;
      CREATE TABLE svc_a.items (id integer PRIMARY KEY);
      CREATE SCHEMA legacy;
      CREATE TABLE legacy.old (id integer PRIMARY KEY);
    `)
    const code = await introspect({ schemas: ["svc_*"] })
    expect(code).toContain('"svc_a.items": {')
    expect(code).not.toContain("legacy")
  })
})
