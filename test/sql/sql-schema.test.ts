import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { PGlite } from "@electric-sql/pglite"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { introspectCommand } from "../../src/cli/commands/introspect.ts"
import { openContext } from "../../src/cli/context.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import type { SchemaResponse } from "../../src/sql/load-schema.ts"
import { loadSqlSchema, schemaJavaScript } from "../../src/sql/sql-schema.ts"
import { cliConfig, recordingIo } from "../cli/cli-config.ts"
import { pgliteDriver } from "../integration/pglite-driver.ts"
import { SCHEMA_SQL } from "./schema-sql.ts"

let dir: string
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "sumak-schema-"))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const load = async (name: string) => (await import(name)) as unknown
async function read(sql: string): Promise<SchemaResponse> {
  const path = join(dir, "schema.sql")
  writeFileSync(path, sql)
  return loadSqlSchema(path, load)
}

/** What `sumak introspect --print` writes for a database made with the same DDL. */
async function introspected(sql: string): Promise<string> {
  const pg = new PGlite()
  await pg.exec(sql)
  const io = recordingIo()
  const config = cliConfig({
    dialect: "pg",
    schema: () => defineSchema({ tables: {} }),
    driver: () => pgliteDriver(pg),
    introspect: { schemas: ["*"] },
  })
  try {
    await introspectCommand(await openContext(config, io), { print: true })
  } finally {
    await pg.close()
  }
  return io.out
}

/** Neither the spaces nor the empty lines of a module. */
const words = (code: string): string => code.replaceAll(/\s+/g, " ").trim()

describe("a schema written in SQL", () => {
  it.each([
    ["with everything", SCHEMA_SQL],
    ["of tables only", "CREATE TABLE t (id integer PRIMARY KEY, name text)"],
    [
      "in two namespaces",
      "CREATE SCHEMA app; CREATE TABLE app.t (id integer); CREATE TABLE u (id integer)",
    ],
  ])(
    "is the module sumak introspect writes, %s",
    async (_, sql) => {
      const response = await read(sql)
      if (!response.ok) throw new Error(response.message)
      const code = await introspected(sql)
      expect(code).toContain("export const")
      expect(response.code).toContain(code.trimEnd())
      const added = response.code!.replace(code.trimEnd(), "")
      expect(words(added)).toMatch(
        /^(?:import \{ defineSchema \} from "sumak" export const schema = defineSchema\(\{ tables \}\) )?export default schema$/,
      )
    },
    60_000,
  )

  it.each([SCHEMA_SQL, "CREATE TABLE t (id integer PRIMARY KEY, name text)"])(
    "runs as the same code without its types",
    async (sql) => {
      const response = await read(sql)
      if (!response.ok) throw new Error(response.message)
      const script = schemaJavaScript(response.code!)
      // Node leaves spaces where a type argument was.
      const calls = (code: string) => words(code).replaceAll(" (", "(")
      expect(calls(script)).toBe(calls(stripTypeScriptTypes(response.code!)))
    },
    60_000,
  )

  it("maps each key to the name in the database", async () => {
    const response = await read(SCHEMA_SQL)
    expect(response).toMatchObject({
      ok: true,
      name: "schema",
      info: {
        tables: { orders: { id: "id", userId: "user_id", total: "total" } },
        ddl: [SCHEMA_SQL],
      },
    })
  }, 60_000)

  it("reads a dump, which empties the search_path", async () => {
    const response = await read(
      "SELECT pg_catalog.set_config('search_path', '', false);\nCREATE TABLE public.t (id integer)",
    )
    expect(response).toMatchObject({ ok: true, info: { tables: { t: { id: "id" } } } })
  }, 60_000)

  it("names the place of an error", async () => {
    const response = await read("CREATE TABLE a (id integer);\nCREATE TABLE b (\n  id intger\n)")
    expect(response).toEqual({
      ok: false,
      message: expect.stringMatching(/schema\.sql:3:6: type "intger" does not exist$/),
      files: [join(dir, "schema.sql")],
    })
  }, 60_000)

  it("says so when the file is not there", async () => {
    expect(await loadSqlSchema(join(dir, "none.sql"), load)).toMatchObject({ ok: false })
  })
})
