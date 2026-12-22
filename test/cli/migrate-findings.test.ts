import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { PGlite } from "@electric-sql/pglite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { parseArgs } from "../../src/cli/args.ts"
import type { CliEnvironment } from "../../src/cli/config.ts"
import { runCli } from "../../src/cli/main.ts"
import { MigrationWouldFailError } from "../../src/migrate/data-checks.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"
import { pgliteDriver } from "../integration/pglite-driver.ts"
import { sharedPglite } from "../integration/shared-pglite.ts"
import { cliConfig, ROOT, runMigrate } from "./cli-config.ts"
import type { CliConfigOptions } from "./cli-config.ts"

let stdout: string
let stderr: string

beforeEach(() => {
  stdout = ""
  stderr = ""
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

const FINDINGS = [
  "warning: set-not-null: making users.email NOT NULL reads every row while the table is locked, and fails on a NULL. Safer: fill the NULLs first; safe: true proves it with a NOT VALID check that is validated while writes go on",
  "warning: index-not-concurrent: writes to users wait until the index users_email_idx is built. Safer: concurrentIndexes: true, or concurrently: true on the index; a partitioned table needs the index on each partition first",
]

describe("the findings of sumak migrate plan", () => {
  let pg: PGlite

  beforeEach(async () => {
    pg = await sharedPglite()
    await pg.exec("CREATE TABLE users (id integer PRIMARY KEY NOT NULL, email text)")
  })

  const config = (
    migrate: CliEnvironment["migrate"] = {},
    extra: Partial<CliConfigOptions> = {},
  ): CliEnvironment =>
    cliConfig({
      dialect: "pg",
      driver: () => pgliteDriver(pg),
      schema: () =>
        defineSchema({
          tables: {
            users: defineTable(
              "users",
              { id: integer().primaryKey(), email: text().notNull() },
              { indexes: [{ name: "users_email_idx", columns: ["email"] }] },
            ),
          },
        }),
      migrate,
      ...extra,
    })

  const run = (
    sub: "push" | "plan",
    flags: Record<string, string | boolean> = {},
    cfg = config(),
  ): Promise<number> => {
    stdout = ""
    stderr = ""
    return runMigrate(cfg, sub, flags)
  }

  it("go to stderr, and their steps are marked in the plan", async () => {
    expect(await run("plan")).toBe(0)
    expect(stderr).toBe(`${FINDINGS.join("\n")}\n2 statements: 1 alter_table, 1 create_index\n`)
    expect(stdout).toBe(
      [
        "-- alter_table [blocking]",
        'ALTER TABLE "users" ALTER COLUMN "email" SET NOT NULL;',
        "",
        "-- create_index [blocking]",
        'CREATE INDEX "users_email_idx" ON "users" ("email");',
        "",
        "",
      ].join("\n"),
    )
  })

  it("--json prints one document on stdout", async () => {
    expect(await run("plan", { json: true })).toBe(0)
    expect(stdout.endsWith("}\n")).toBe(true)
    const printed = JSON.parse(stdout) as Record<string, unknown[]>
    expect(Object.keys(printed)).toEqual(["steps", "removals", "warnings", "findings"])
    expect(printed.steps).toEqual([
      {
        sql: 'ALTER TABLE "users" ALTER COLUMN "email" SET NOT NULL',
        kind: "alter_table",
        destructive: false,
      },
      {
        sql: 'CREATE INDEX "users_email_idx" ON "users" ("email")',
        kind: "create_index",
        destructive: false,
      },
    ])
    expect(printed.removals).toEqual([])
    expect(printed.warnings).toEqual([])
    expect(printed.findings).toMatchObject([
      { code: "set-not-null", severity: "warning", step: 0, table: "users", column: "email" },
      { code: "index-not-concurrent", severity: "warning", step: 1, table: "users" },
    ])
  })

  it("--fail-on warning resolves to 1 while there is a warning", async () => {
    expect(await run("plan", { "fail-on": "warning" })).toBe(1)
    expect(stdout).toContain("SET NOT NULL")
    const online = config({ safe: true, concurrentIndexes: true })
    expect(await run("plan", { "fail-on": "warning" }, online)).toBe(0)
    expect(stderr).toMatch(/^5 statements: [^;\n]*\n$/)
    expect(stdout).not.toContain("[blocking]")
    expect(stdout).toContain('VALIDATE CONSTRAINT "users_email_not_null"')
    expect(stdout).toContain("CREATE INDEX CONCURRENTLY")
  })

  it("--check resolves to 2 while the plan has a statement, and changes nothing", async () => {
    expect(await run("plan", { check: true })).toBe(2)
    expect(stdout).toContain("SET NOT NULL")
    expect(await run("plan", { check: true, json: true })).toBe(2)
    expect(await run("plan", { check: true, "fail-on": "warning" })).toBe(1)
    const { rows } = await pg.query(
      "SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname <> 'information_schema' AND n.nspname NOT LIKE 'pg_%' AND c.relkind = 'r'",
    )
    expect(rows).toEqual([{ relname: "users" }])

    await run("push")
    expect(await run("plan", { check: true })).toBe(0)
    expect(stdout).toBe("-- no changes\n")
  })

  it("push prints them before it runs, and runs what migrate.safe asks for", async () => {
    expect(await run("push", {}, config({ safe: true }))).toBe(0)
    expect(stderr).toBe(`${FINDINGS[1]}\napplied 5 step(s)\n`)
    expect(await run("plan")).toBe(0)
    expect(stdout).toBe("-- no changes\n")
  })

  it("--json prints a document for a plan without steps too", async () => {
    await run("push")
    expect(await run("plan", { json: true, "fail-on": "warning" })).toBe(0)
    expect(stdout).toBe('{"steps":[],"removals":[],"warnings":[],"findings":[]}\n')
  })

  it("an info finding neither fails nor marks the plan", async () => {
    await run("push")
    const dropped = config(
      {},
      {
        schema: () =>
          defineSchema({
            tables: { users: { id: integer().primaryKey(), email: text().notNull() } },
          }),
      },
    )
    expect(await run("plan", { "fail-on": "warning" }, dropped)).toBe(0)
    expect(stderr).toMatch(/^info: drop-index: /)
    expect(stdout).toContain("-- drop_index [destructive]\n")
  })

  it("prints nothing on stdout when the rows do not allow the plan", async () => {
    await pg.exec("INSERT INTO users VALUES (1, NULL)")
    for (const [sub, flags] of [
      ["plan", { json: true }],
      ["plan", {}],
      ["push", {}],
    ] as const) {
      await expect(run(sub, flags)).rejects.toBeInstanceOf(MigrationWouldFailError)
      expect(stdout).toBe("")
    }
  })

  it("refuses the plan flags on push, and another value of --fail-on", async () => {
    expect(() => parseArgs(["migrate", "push", "--json"])).toThrow(
      "--json is not a flag of migrate push; it is one of migrate plan",
    )
    expect(() => parseArgs(["migrate", "push", "--fail-on", "warning"])).toThrow(
      "--fail-on is not a flag of migrate push; it is one of migrate generate, plan",
    )
    await expect(run("plan", { "fail-on": "info" })).rejects.toThrow(
      '--fail-on takes warning, got "info"',
    )
  })
})

describe("the exit code of sumak migrate plan", () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "sumak-findings-"))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const configFile = async (row: string): Promise<string> => {
    const path = join(dir, "sumak.config.mjs")
    const root = ROOT
    await writeFile(
      path,
      `
      import Database from "${root}/node_modules/better-sqlite3/lib/index.js"
      import { betterSqlite3Driver } from "${root}/src/drivers/better-sqlite3.ts"
      import { integer, text } from "${root}/src/schema/column.ts"
      import { defineSchema } from "${root}/src/schema/define-schema.ts"
      import { sqliteDialect } from "${root}/src/dialect/sqlite.ts"
      import { sumak } from "${root}/src/sumak.ts"

      const schema = defineSchema({
        tables: { t: { id: integer().primaryKey(), a: text().notNull() } },
      })

      export default {
        db() {
          const db = new Database(":memory:")
          db.exec("CREATE TABLE t (id integer PRIMARY KEY NOT NULL, a text)")
          db.exec("INSERT INTO t VALUES (1, ${row})")
          return sumak({ dialect: sqliteDialect(), driver: betterSqlite3Driver(db), schema })
        },
      }
    `,
      "utf8",
    )
    return path
  }

  it("is 1 for --fail-on warning, and 0 without it", async () => {
    const path = await configFile("'x'")
    expect(await runCli(["migrate", "plan", "--config", path])).toBe(0)
    expect(await runCli(["migrate", "plan", "--fail-on", "warning", "--config", path])).toBe(1)
    expect(stderr).toContain("warning: table-rewrite: rebuilds t:")
    expect(stderr).toContain("warning: set-not-null: making t.a NOT NULL")
  })

  it("is 1 with the message when the rows do not allow the plan", async () => {
    const path = await configFile("NULL")
    expect(await runCli(["migrate", "plan", "--json", "--config", path])).toBe(1)
    expect(stdout).toBe("")
    expect(stderr).toBe(
      "error: cannot make t.a NOT NULL: 1 row has a NULL in it. Nothing was changed; fill it first.\n",
    )
  })
})
