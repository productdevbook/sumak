import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { INIT_DRIVERS, initFiles } from "../../src/cli/init-files.ts"
import { runCli } from "../../src/cli/main.ts"
import type { SQLDialect } from "../../src/types.ts"
import { recordingIo } from "./cli-config.ts"

const peers = (
  JSON.parse(readFileSync("package.json", "utf8")) as { peerDependencies: Record<string, string> }
).peerDependencies

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sumak-init-"))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const read = (name: string): string => readFileSync(join(dir, name), "utf8")

const init = async (argv: readonly string[], over: Parameters<typeof recordingIo>[0] = {}) => {
  const io = recordingIo({ cwd: dir, ...over })
  const code = await runCli(["init", ...argv], io)
  return { code, out: io.out, err: io.err, questions: io.questions }
}

describe("sumak init", () => {
  it("writes the config and the schema, and prints what to install", async () => {
    const { code, out, err, questions } = await init(["--dialect", "pg", "--driver", "pg"])
    expect({ code, out, questions }).toEqual({ code: 0, out: "", questions: [] })
    expect(err).toBe(`wrote sumak.config.ts
wrote src/schema.ts
npm install sumak "pg@${peers.pg}"
npm install --save-dev @types/node @types/pg
`)
    expect(read("sumak.config.ts")).toBe(`import { Pool } from "pg"
import { sumak } from "sumak"
import { defineConfig } from "sumak/cli"
import { pgDriver } from "sumak/drivers/pg"
import { pgDialect } from "sumak/pg"

import { schema } from "./src/schema.ts"

export default defineConfig({
  db: () =>
    sumak({
      dialect: pgDialect(),
      driver: pgDriver(new Pool({ connectionString: process.env.DATABASE_URL })),
      schema,
    }),
})
`)
    expect(read("src/schema.ts")).toBe(`import { defineSchema, serial, text } from "sumak"

export const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
    },
  },
})
`)
  })

  it("connects the pool of SQL Server first", async () => {
    await init(["--dialect", "mssql", "--driver", "mssql"])
    expect(read("sumak.config.ts")).toContain(`export default defineConfig({
  db: async () => {
    const pool = await mssql.connect(process.env.DATABASE_URL!)
    return sumak({
      dialect: mssqlDialect(),
      driver: mssqlDriver(pool, { types: mssql }),
      schema,
    })
  },
})
`)
  })

  it("asks a terminal for what is missing", async () => {
    const over = { isTTY: true, answers: ["sqlite", "better-sqlite3 "] }
    const { code, questions } = await init([], over)
    expect(code).toBe(0)
    expect(questions).toHaveLength(2)
    expect(questions[0]).toBe("dialect (pg, mysql, sqlite, mssql): ")
    expect(questions[1]).toMatch(/^driver for sqlite \(.*better-sqlite3.*\): $/)
    expect(read("sumak.config.ts")).toContain('betterSqlite3Driver(new Database("app.db"))')
  })

  it.each<[string[], string]>([
    [[], "init needs --dialect, one of pg, mysql, sqlite, mssql"],
    [["--driver", "pg"], "init needs --dialect"],
    [["--dialect", "mysql"], "init needs --driver for mysql, one of mysql2"],
    [["--dialect", "oracle"], '--dialect is one of pg, mysql, sqlite, mssql, not "oracle"'],
    [
      ["--dialect", "mysql", "--driver", "pg"],
      '--driver for mysql is one of mysql2, bun-sql, not "pg"',
    ],
  ])("exits 1 without a terminal for %j", async (argv, message) => {
    const { code, err, questions } = await init(argv)
    expect(code).toBe(1)
    expect(err).toContain(`error: ${message}`)
    expect(questions).toEqual([])
    expect(existsSync(join(dir, "sumak.config.ts"))).toBe(false)
  })

  it("overwrites nothing without --force", async () => {
    const argv = ["--dialect", "mysql", "--driver", "mysql2"]
    writeFileSync(join(dir, "sumak.config.ts"), "// mine")
    const one = await init(argv)
    expect(one.code).toBe(1)
    expect(one.err).toBe(
      "error: sumak.config.ts exists; nothing was written. Pass --force to overwrite\n",
    )
    expect(existsSync(join(dir, "src"))).toBe(false)
    expect((await init([...argv, "--force"])).code).toBe(0)
    expect(read("sumak.config.ts")).toContain("mysql2Driver(createPool(")
    expect((await init(argv)).err).toContain("sumak.config.ts and src/schema.ts exist;")
  })
})

describe("what is there before sumak init", () => {
  const argv = ["--dialect", "pg", "--driver", "pg"]

  it.each(["sumak.config.mts", "sumak.config.js", "sumak.config.mjs"])(
    "refuses a second config next to %s, also with --force",
    async (name) => {
      writeFileSync(join(dir, name), "// mine")
      for (const flags of [argv, [...argv, "--force"]]) {
        const { code, err } = await init(flags)
        expect(code).toBe(1)
        expect(err).toContain(`error: ${name} exists, and the CLI takes one config`)
      }
      expect(existsSync(join(dir, "sumak.config.ts"))).toBe(false)
      expect(read(name)).toBe("// mine")
    },
  )

  it("does not write through a link whose target is gone", async () => {
    const target = join(dir, "elsewhere.ts")
    try {
      symlinkSync(target, join(dir, "sumak.config.ts"), "file")
    } catch (error) {
      if ((error as { code?: string }).code === "EPERM") return
      throw error
    }
    const { code, err } = await init(argv)
    expect(code).toBe(1)
    expect(err).toContain("sumak.config.ts exists")
    expect(existsSync(target)).toBe(false)
  })
})

describe("what sumak init can write", () => {
  it("is a config for every adapter of the package", async () => {
    const { exports } = JSON.parse(readFileSync("package.json", "utf8")) as { exports: object }
    const adapters = Object.values(INIT_DRIVERS).flatMap((d) =>
      Object.values(d).map((driver) => `./drivers/${driver.adapter}`),
    )
    expect([...new Set(adapters)].toSorted()).toEqual(
      Object.keys(exports)
        .filter((key) => key.startsWith("./drivers/"))
        .toSorted(),
    )
    for (const { adapter, factory } of Object.values(INIT_DRIVERS).flatMap((d) =>
      Object.values(d),
    )) {
      const source = readFileSync(`src/drivers/${adapter}.ts`, "utf8")
      expect(source).toContain(`export function ${factory}`)
    }
  })

  it("is the fourteen pairs", () => {
    expect(Object.entries(INIT_DRIVERS).map(([d, drivers]) => [d, Object.keys(drivers)])).toEqual([
      ["pg", ["pg", "postgres", "neon-http", "aws-data-api", "pglite", "bun-sql"]],
      ["mysql", ["mysql2", "bun-sql"]],
      ["sqlite", ["better-sqlite3", "node-sqlite", "bun-sqlite", "libsql", "d1"]],
      ["mssql", ["mssql"]],
    ])
  })

  it.each<[SQLDialect, string, string, string]>([
    ["pg", "postgres", "postgres-js", "postgresJsDriver(postgres(process.env.DATABASE_URL!))"],
    ["pg", "pglite", "pglite", 'pgliteDriver(new PGlite("./pgdata"))'],
    ["sqlite", "node-sqlite", "node-sqlite", 'nodeSqliteDriver(new DatabaseSync("app.db"))'],
    ["pg", "neon-http", "neon-http", "neonHttpDriver(neon(process.env.DATABASE_URL!))"],
    [
      "pg",
      "aws-data-api",
      "aws-data-api",
      `dataApiDriver(new RDSData({}), {
        resourceArn: process.env.CLUSTER_ARN!,
        secretArn: process.env.SECRET_ARN!,
        database: process.env.DATABASE_NAME!,
      })`,
    ],
    ["pg", "bun-sql", "bun-sql", "bunSqlDriver(new SQL(process.env.DATABASE_URL!))"],
    ["mysql", "bun-sql", "bun-sql", "bunSqlDriver(new SQL(process.env.DATABASE_URL!))"],
    ["sqlite", "bun-sqlite", "bun-sqlite", 'bunSqliteDriver(new Database("app.db"))'],
    [
      "sqlite",
      "libsql",
      "libsql",
      'libsqlDriver(createClient({ url: "file:app.db", intMode: "bigint" }))',
    ],
  ])("%s with %s", (dialect, driver, adapter, call) => {
    const text = initFiles(dialect, driver)["sumak.config.ts"]!
    expect(text).toContain(`import { ${call.split("(")[0]} } from "sumak/drivers/${adapter}"`)
    expect(text).toContain(`      driver: ${call},\n`)
  })
})

describe("what sumak init says about a driver", () => {
  it("D1: a config without a driver, and how its files are applied", async () => {
    const { code, err } = await init(["--dialect", "sqlite", "--driver", "d1"])
    expect(code).toBe(0)
    expect(read("sumak.config.ts")).toContain("db: sumak({ dialect: sqliteDialect(), schema }),")
    expect(read("sumak.config.ts")).not.toContain("d1Driver")
    expect(err).toContain("npm install sumak\n")
    expect(err).toContain("in the Worker pass d1Driver(env.DB)")
    expect(err).toContain("D1 has no transactions")
    expect(err).toContain("wrangler d1 execute <database> --remote --file <file>")
  })

  it("neon-http: what works, and what needs migrate.driver", async () => {
    const { err } = await init(["--dialect", "pg", "--driver", "neon-http"])
    const range = peers["@neondatabase/serverless"]
    expect(err).toContain(`npm install sumak "@neondatabase/serverless@${range}"\n`)
    expect(err).toContain(
      "this driver has no transactions: migrate generate, check, hash and squash",
    )
    expect(err).toContain("the other migrate commands need migrate.driver")
  })

  it("the drivers of Bun: how to run the commands", async () => {
    const { err } = await init(["--dialect", "sqlite", "--driver", "bun-sqlite"])
    expect(err).toContain("npm install --save-dev @types/node @types/bun\n")
    expect(err).toContain("bunx --bun sumak")
  })
})
