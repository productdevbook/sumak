import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { openContext } from "../../src/cli/context.ts"
import { CliError } from "../../src/cli/errors.ts"
import { loadConfig, loadFailure, selectEnvironment } from "../../src/cli/load-config.ts"
import { runCli } from "../../src/cli/main.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import type { Driver } from "../../src/driver/types.ts"
import { multiTenant } from "../../src/plugin/factories.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { mockDriver } from "../helpers/driver.ts"
import { noDatabase, recordingIo } from "./cli-config.ts"

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "sumak-config-"))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const io = (env: Record<string, string> = {}) => ({ cwd: dir, env })
const put = (name: string, text = `export default { migrations: "${name}" }`): Promise<void> =>
  writeFile(join(dir, name), text)
const rejected = async (promise: Promise<unknown>): Promise<CliError> => {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(CliError)
  expect((error as CliError).code).toBe("SUMAK_CLI_CONFIG")
  return error as CliError
}

describe("the config file", () => {
  it.each(["sumak.config.ts", "sumak.config.mts", "sumak.config.js", "sumak.config.mjs"])(
    "is %s when it is the only one",
    async (name) => {
      await put(name)
      expect((await loadConfig(io())).migrations).toBe(name)
    },
  )

  it("is --config, else SUMAK_CONFIG, else the one that is there", async () => {
    await put("sumak.config.mjs")
    await put("env.mjs")
    await put("flag.mjs")
    const env = io({ SUMAK_CONFIG: "env.mjs" })
    expect((await loadConfig(env, { path: "flag.mjs" })).migrations).toBe("flag.mjs")
    expect((await loadConfig(env)).migrations).toBe("env.mjs")
    expect((await loadConfig(io({ SUMAK_CONFIG: "" }))).migrations).toBe("sumak.config.mjs")
  })

  it("is refused when there are two, or none", async () => {
    expect((await rejected(loadConfig(io()))).message).toContain(
      "sumak.config.ts, sumak.config.mts, sumak.config.js, sumak.config.mjs",
    )
    await put("sumak.config.ts")
    await put("sumak.config.mjs")
    expect((await rejected(loadConfig(io()))).message).toContain(
      "sumak.config.ts and sumak.config.mjs",
    )
  })

  it("names a file that is not there", async () => {
    const { message } = await rejected(loadConfig(io(), { path: "gone.mjs" }))
    expect(message).toBe(`there is no config at ${join(dir, "gone.mjs")}`)
  })

  it.each([
    ["dialect", '{ dialect: "pg" }'],
    ["driver", "{ driver: () => ({}) }"],
    ["schema", "{ schema: () => ({}) }"],
    ["outFile", '{ outFile: "x.ts" }'],
    ["a driver in an environment", "{ environments: { prod: { driver: () => ({}) } } }"],
  ])("with %s names the form it takes now", async (_, config) => {
    await put("sumak.config.mjs", `export default ${config}`)
    const own = recordingIo({ cwd: dir })
    const argv = config.includes("prod") ? ["--env", "prod"] : []
    expect(await runCli(["migrate", "plan", ...argv], own)).toBe(1)
    expect(own.err).toBe(
      "error: the config takes the app's sumak instance since 0.9: defineConfig({ db })\n",
    )
  })

  it("refuses a migrate.driver that is no function", async () => {
    await put("sumak.config.mjs", 'export default { migrate: { driver: "postgres://direct" } }')
    expect((await rejected(loadConfig(io()))).message).toContain(
      "`migrate.driver` must be a function",
    )
  })
})

describe("--env", () => {
  const config = {
    migrations: "./base",
    migrate: { safe: true, exclude: ["a"] },
    environments: { prod: { migrate: { exclude: ["b"] } }, staging: {} },
  }

  it("replaces whole keys and merges nothing", () => {
    expect(selectEnvironment(config, "prod")).toEqual({
      migrations: "./base",
      migrate: { exclude: ["b"] },
    })
    expect(selectEnvironment(config, "staging")).toEqual({
      migrations: "./base",
      migrate: { safe: true, exclude: ["a"] },
    })
    expect(selectEnvironment(config)).not.toHaveProperty("environments")
  })

  it("lists the names for one it does not have", () => {
    expect(() => selectEnvironment(config, "qa")).toThrow(
      "the config has no environment qa; it has prod, staging",
    )
    expect(() => selectEnvironment({}, "qa")).toThrow("it has none")
    expect(() => selectEnvironment(config, "toString")).toThrow("no environment toString")
  })

  it("calls only the db of the environment", async () => {
    const called: string[] = []
    const make = (name: string) => () => {
      called.push(name)
      return sumak({ dialect: pgDialect(), schema: defineSchema({ tables: {} }) })
    }
    const chosen = selectEnvironment(
      { db: make("base"), environments: { a: { db: make("a") }, b: { db: make("b") } } },
      "b",
    )
    await openContext(chosen, recordingIo())
    expect(called).toEqual(["b"])
  })
})

describe("loadFailure", () => {
  const failure = (path: string, code: string, message: string): string =>
    loadFailure(path, Object.assign(new Error(message), { code }), "v22.12.0")

  it("names the flag, the version and .mjs for a .ts file Node cannot read", () => {
    const text = failure(
      "/a/sumak.config.ts",
      "ERR_UNKNOWN_FILE_EXTENSION",
      "Unknown file extension",
    )
    expect(text).toContain("v22.12.0: Unknown file extension\n")
    expect(text).toContain("Node 22.18")
    expect(text).toContain("NODE_OPTIONS=--experimental-strip-types")
    expect(text).toContain(".mjs")
  })

  it.each(["ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX", "ERR_INVALID_TYPESCRIPT_SYNTAX"])(
    "says what to remove for %s",
    (code) => {
      expect(failure("/a/sumak.config.ts", code, "\n  x TypeScript enum\n")).toContain(
        "TypeScript enum\nNode only strips types: remove enum, namespace and parameter properties",
      )
    },
  )

  it("asks for the extension of a relative import, not for one of a package", () => {
    const code = "ERR_MODULE_NOT_FOUND"
    const relative = "Cannot find module '/a/schema' imported from /a/sumak.config.ts"
    expect(failure("/a/sumak.config.ts", code, relative)).toContain(
      "relative imports need the file extension (./schema.ts)",
    )
    const bare = "Cannot find package 'pg' imported from /a/sumak.config.ts"
    expect(failure("/a/sumak.config.ts", code, bare)).toBe(
      `cannot load /a/sumak.config.ts on Node v22.12.0: ${bare}`,
    )
  })
})

describe("the instance of the config", () => {
  const schema = defineSchema({
    tables: { ss_users: { id: serial().primaryKey(), name: text().notNull() } },
    enums: { ss_role: ["a", "b"] },
  })

  it("gives its dialect, its whole schema and its driver, and none of its plugins", async () => {
    const seen: unknown[] = []
    const driver = noDatabase("mysql")
    const app = sumak({
      dialect: mysqlDialect({ flavor: "mariadb", version: "11.4" }),
      schema,
      driver,
      plugins: [
        multiTenant({
          tables: ["ss_users"],
          column: "name",
          tenantId: () => {
            seen.push("plugin")
            return "a"
          },
        }),
      ],
      hooks: { "query:before": () => void seen.push("hook") },
      onQuery: () => void seen.push("onQuery"),
    })
    const ctx = await openContext({ db: app }, recordingIo())
    expect(ctx.desired).toBe(schema)
    expect(ctx.dialect).toBe("mysql")
    expect(ctx.offline.driverOrNull()).toBeUndefined()
    const db = (await ctx.connect()) as unknown as typeof app
    expect(db.driverOrNull()).toBe(driver)
    expect(db.dialect.flavor).toBe("mariadb")
    expect(db.dialect.version).toMatchObject({ major: 11, minor: 4 })
    const query = db.selectFrom("ss_users").select("id")
    query.toSQL()
    await expect(query.many()).rejects.toThrow()
    expect(seen).toEqual([])
  })

  it("may come from an async function", async () => {
    const app = sumak({ dialect: pgDialect(), schema })
    const ctx = await openContext({ db: async () => app }, recordingIo())
    expect(ctx.desired).toBe(schema)
  })

  it.each([{}, { db: schema }, { db: () => null }])(
    "is refused when it is none: %#",
    async (config) => {
      const { message } = await rejected(openContext(config as never, recordingIo()))
      expect(message).toContain("defineConfig({ db })")
    },
  )

  it("needs a driver only when the command opens a database", async () => {
    const ctx = await openContext({ db: sumak({ dialect: pgDialect(), schema }) }, recordingIo())
    expect((await rejected(ctx.connect())).message).toContain("has no driver")
    expect((await rejected(ctx.connectShadow())).message).toContain("migrate.shadow")
  })
})

describe("closing", () => {
  const recording = (closed: string[], name: string, fail = false): Driver =>
    mockDriver("pg", {
      connection: "single",
      query: async () => {
        if (fail) throw new Error("no such table")
        return []
      },
      execute: async () => ({ affected: 0 }),
      close: async () => void closed.push(name),
    })
  // A module is loaded once for each path, so every run has a config of its own.
  let runs = 0
  const run = async (argv: string[], over: Record<string, unknown>, fail = false) => {
    const closed: string[] = []
    const db = () =>
      sumak({
        dialect: pgDialect(),
        schema: defineSchema({ tables: {} }),
        driver: recording(closed, "app", fail),
      })
    const key = `sumak-test-${++runs}`
    const slots = globalThis as Record<string, unknown>
    slots[key] = {
      db,
      migrate: { driver: () => recording(closed, "direct", fail) },
      ...over,
    }
    try {
      await put(`${key}.mjs`, `export default globalThis[${JSON.stringify(key)}]`)
      const own = recordingIo({ cwd: dir })
      const code = await runCli([...argv, "--config", `${key}.mjs`], own)
      return { code, closed, err: own.err }
    } finally {
      delete slots[key]
    }
  }

  it("closes each driver once after success and after failure", async () => {
    expect(await run(["migrate", "plan"], {})).toMatchObject({ code: 0, closed: ["app", "direct"] })
    expect(await run(["migrate", "plan"], {}, true)).toMatchObject({
      code: 1,
      closed: ["app", "direct"],
    })
  })

  it("closes the app's driver after a command that opened no database", async () => {
    expect(await run(["migrate", "check"], {})).toMatchObject({ code: 0, closed: ["app"] })
  })

  it("keeps the exit code when closing fails", async () => {
    const db = () =>
      sumak({
        dialect: pgDialect(),
        schema: defineSchema({ tables: {} }),
        driver: {
          ...recording([], "app"),
          close: async () => {
            throw new Error("socket gone")
          },
        },
      })
    const { code, err } = await run(["migrate", "check"], { db })
    expect(code).toBe(0)
    expect(err).toMatch(/^warning: the connection was not closed: .*socket gone/)
  })
})
