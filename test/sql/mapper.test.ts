import { spawn } from "node:child_process"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { BASE, ensureDist, MAPPER, RpcClient, SqlProjectFixture } from "./sql-project.ts"

// The describing database is the installed @electric-sql/pglite.

const TIMEOUT = 60_000
let fixture: SqlProjectFixture
let mapper: RpcClient
let ended = false

const open = (projectHandle: string, options: unknown) =>
  mapper.request("openProject", {
    configFileName: `${fixture.root}/tsconfig.json`,
    projectHandle,
    options,
    compilerOptions: {},
  })

const transform = (projectHandle: string, content: string) =>
  mapper.request("transform", {
    fileName: `${fixture.root}/src/reports/a.sql`,
    content,
    projectHandle,
  })

const SCHEMA = { schema: "./src/schema.ts" }

beforeAll(async () => {
  ensureDist()
  fixture = new SqlProjectFixture({
    "src/default.ts": 'import { schema } from "./schema.js"\nexport default schema\n',
    "src/none.ts": "export const schema = 1\n",
    "src/typo.ts": "export const schema = = 1\n",
    "src/quits.ts": "process.exit(3)\n",
  })
  const child = spawn("node", [MAPPER], { cwd: fixture.root })
  child.on("exit", () => {
    ended = true
  })
  mapper = new RpcClient(child)
  await mapper.request("initialize", {})
}, 240_000)

afterAll(() => {
  mapper.close()
  fixture.remove()
})

describe("the mapper process", () => {
  it(
    "opens a project whose schema prints, and watches what the schema imports",
    async () => {
      const opened = await open("a", SCHEMA)
      expect(opened.optionDiagnostics).toEqual([])
      expect([...opened.watchedFiles].sort()).toEqual([
        `${fixture.root}/src/people.ts`,
        `${fixture.root}/src/schema.ts`,
      ])
      const { text, extension } = await transform("a", "SELECT id FROM users")
      expect(extension).toBe(".ts")
      expect(text).toContain('typeof import("../schema.js").schema')
    },
    TIMEOUT,
  )

  it(
    "has another identity when the types could differ, and the same when not",
    async () => {
      const first = await open("b", SCHEMA)
      expect((await open("b", SCHEMA)).configIdentity).toBe(first.configIdentity)
      fixture.write("src/people.ts", BASE["src/people.ts"]!.replace("year:", "years:"))
      try {
        const changed = await open("b", SCHEMA)
        expect(changed.configIdentity).not.toBe(first.configIdentity)
        expect((await transform("b", "SELECT years FROM orders")).text).toContain("years")
      } finally {
        fixture.write("src/people.ts", BASE["src/people.ts"]!)
      }
    },
    TIMEOUT,
  )

  it(
    "takes the default export",
    async () => {
      expect((await open("c", { schema: "./src/default.ts" })).optionDiagnostics).toEqual([])
      expect((await transform("c", "SELECT id FROM users")).text).toContain(
        'typeof import("../default.js").default',
      )
    },
    TIMEOUT,
  )

  it.each([
    ["no schema", {}, "schema", "schema is required"],
    ["a file that is not there", { schema: "./src/nope.ts" }, "schema", "nope.ts"],
    ["a module without a schema", { schema: "./src/none.ts" }, "schema", "no defineSchema() value"],
    ["a syntax error", { schema: "./src/typo.ts" }, "schema", "typo.ts"],
    ["a module that ends the process", { schema: "./src/quits.ts" }, "schema", "quits.ts"],
    ["another dialect", { ...SCHEMA, dialect: "oracle" }, "dialect", "dialect must be one of pg"],
    ["an unknown option", { ...SCHEMA, casing: true }, "casing", "unknown option casing"],
    ["a server without its variable", { ...SCHEMA, dialect: "mssql" }, "url", "mssql needs url"],
    [
      "an address for the variable",
      { ...SCHEMA, dialect: "mysql", url: "mysql://root@db/x" },
      "url",
      "the name of the environment variable",
    ],
    [
      "a server that is not asked",
      { ...SCHEMA, url: "DATABASE_URL" },
      "url",
      "pg is described without a server",
    ],
    [
      "a cache nobody writes",
      { ...SCHEMA, dialect: "sqlite", cache: "a.json" },
      "cache",
      "for the dialects mysql and mssql",
    ],
    [
      "a flavor of another dialect",
      { ...SCHEMA, flavor: "mariadb" },
      "flavor",
      "for the dialect mysql",
    ],
    [
      "a SQL schema of another dialect",
      { schema: "./src/schema.sql", dialect: "sqlite" },
      "schema",
      "is for PostgreSQL",
    ],
  ])(
    "reports %s on the option and lives on",
    async (_, options, option, message) => {
      const { optionDiagnostics, configIdentity } = await open("d", options)
      expect(optionDiagnostics).toHaveLength(1)
      expect(optionDiagnostics[0].path).toEqual([option])
      expect(optionDiagnostics[0].messageText).toContain(message)
      expect(configIdentity).not.toBe("")
      expect((await transform("d", "SELECT 1")).text).toContain("=> SqlFileQuery<any>")
      expect(ended).toBe(false)
    },
    TIMEOUT,
  )

  it(
    "answers a statement it cannot describe with a type error, not with an error",
    async () => {
      await open("e", SCHEMA)
      for (const content of ["", "SELECT 'open", "DROP TABLE users", "SELECT nope", "SELECT \0"]) {
        expect((await transform("e", content)).text).toContain("export const sumak_sql_error")
      }
      expect((await transform("e", "SELECT id FROM users")).text).toContain("export interface Row")
    },
    TIMEOUT,
  )

  it("answers an unknown request with an error and lives on", async () => {
    const { error } = await mapper.answer("nope", {})
    expect(error?.message).toBe("unknown method nope")
    expect(await mapper.request("closeProject", { projectHandle: "a" })).toBeNull()
    expect(ended).toBe(false)
  })
})
