import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { errorText } from "../../src/cli/errors.ts"
import { runCli } from "../../src/cli/main.ts"
import { DbError } from "../../src/errors.ts"
import { MigrationStepError } from "../../src/migrate/runner.ts"
import { ROOT } from "./cli-config.ts"

const step = (cause: unknown): MigrationStepError =>
  new MigrationStepError({
    index: 0,
    total: 1,
    sql: "SELECT 1",
    applied: [],
    transactional: true,
    dialect: "pg",
    cause,
  })

const failed = (
  dialect: DbError["dialect"],
  nativeCode: string | number | undefined,
  cause: unknown,
  kind: DbError["kind"] = "unknown",
): DbError => new DbError({ kind, dialect, sql: "SELECT 1", nativeCode, cause })

describe("errorText", () => {
  it("shows the message of the client under a failed step", () => {
    const cause = new Error('relation "nowhere" does not exist')
    const error = step(failed("pg", "42P01", cause))
    expect(errorText(error)).toBe(`${error.message}\n  relation "nowhere" does not exist`)
  })

  it("indents every line of it", () => {
    expect(errorText(step(new Error("one\ntwo")))).toMatch(/\n {2}one\n {2}two$/)
  })

  it.each([
    ["pg", "22P02", "unknown", 'invalid input syntax for type integer: "SECRET"'],
    ["mysql", 1062, "unique", "Duplicate entry 'SECRET' for key 'users.email'"],
    ["mysql", 1366, "unknown", "Incorrect integer value: 'SECRET' for column 'a' at row 1"],
    ["mssql", 2627, "unique", "Cannot insert duplicate key. The value is (SECRET)."],
    ["mssql", 1505, "unknown", "The duplicate key value is (SECRET)."],
    ["mssql", 220, "unknown", "Arithmetic overflow error for data type tinyint, value = SECRET."],
    ["mssql", 232, "unknown", "Arithmetic overflow error for type tinyint, value = SECRET."],
    ["mysql", 1300, "unknown", "Invalid utf8mb4 character string: 'SECRET'"],
    ["mysql", 1526, "unknown", "Table has no partition for value SECRET"],
    ["mssql", 245, "unknown", "Conversion failed when converting the value 'SECRET'"],
  ] as const)("leaves out a value of a row: %s %s", (dialect, code, kind, message) => {
    const text = errorText(step(failed(dialect, code, new Error(message), kind)))
    expect(text).not.toContain("SECRET")
    expect(text).toContain(`code ${code}`)
    expect(text).toContain("is left out")
  })

  it("falls back to its own message when the client gives none", () => {
    expect(errorText(failed("pg", "42P01", new AggregateError([])))).toBe(
      "database error (code 42P01)",
    )
    expect(errorText(failed("pg", undefined, "text"))).toBe("database error")
  })
})

describe("a failed step of a command", () => {
  let dir: string
  let stderr: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sumak-error-"))
    stderr = ""
    vi.spyOn(process.stdout, "write").mockImplementation(() => true)
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string) => {
      stderr += chunk
      return true
    }) as typeof process.stderr.write)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(dir, { recursive: true, force: true })
  })

  it.each(["up", "verify"])("migrate %s prints it and exits 1", async (command) => {
    const src = `${ROOT}/src`
    const config = join(dir, "sumak.config.mjs")
    writeFileSync(
      config,
      `import { createRequire } from "node:module"
import { betterSqlite3Driver } from "${src}/drivers/better-sqlite3.ts"
import { sqliteDialect } from "${src}/dialect/sqlite.ts"
import { defineSchema } from "${src}/schema/define-schema.ts"
import { sumak } from "${src}/sumak.ts"
const Database = createRequire("${ROOT}/package.json")("better-sqlite3")
export default {
  db: () => sumak({
    dialect: sqliteDialect(),
    driver: betterSqlite3Driver(new Database(":memory:")),
    schema: defineSchema({ tables: {} }),
  }),
  migrations: ${JSON.stringify(dir)},
}`,
    )
    writeFileSync(join(dir, "20261218143000_bad.sql"), "INSERT INTO nowhere VALUES (1);\n")
    expect(await runCli(["migrate", "hash", "--config", config])).toBe(0)
    stderr = ""
    expect(await runCli(["migrate", command, "--config", config])).toBe(1)
    expect(stderr).toContain("error: step 1/1 of 20261218143000_bad.sql failed: ")
    expect(stderr).toContain("\n  no such table: nowhere\n")
  })
})
