import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { clientOf, inRange, installedVersion, installText } from "../../src/cli/clients.ts"
import { doctor } from "../../src/cli/commands/doctor.ts"
import { openContext } from "../../src/cli/context.ts"
import { loadFailure } from "../../src/cli/load-config.ts"
import type { Driver } from "../../src/driver/types.ts"
import { d1Driver } from "../../src/drivers/d1.ts"
import type { D1Statement } from "../../src/drivers/d1.ts"
import { neonHttpDriver } from "../../src/drivers/neon-http.ts"
import { InternalError } from "../../src/errors.ts"
import { ConnectionNotSupportedError } from "../../src/errors.ts"
import { integer } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import type { SQLDialect } from "../../src/types.ts"
import { mockDriver } from "../helpers/driver.ts"
import { cliConfig, recordingIo } from "./cli-config.ts"

const { peerDependencies: peers } = JSON.parse(readFileSync("package.json", "utf8")) as {
  peerDependencies: Record<string, string>
}

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sumak-clients-"))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const install = (name: string, version: string): void => {
  mkdirSync(join(dir, "node_modules", name), { recursive: true })
  writeFileSync(join(dir, "node_modules", name, "package.json"), JSON.stringify({ version }))
}

describe("inRange", () => {
  it("throws an InternalError for a form peerDependencies does not have", () => {
    expect(() => inRange("1.0.0", "~1.0.0")).toThrow(InternalError)
  })

  it.each<[string, string, boolean]>([
    ["4.1.1", "^4.1.1", true],
    ["4.1.0", "^4.1.1", false],
    ["5.0.0", "^4.1.1", false],
    ["0.18.9", "^0.18.0", true],
    ["0.19.0", "^0.18.0", false],
    ["0.6.3", ">=0.3.0 <0.7", true],
    ["0.7.0", ">=0.3.0 <0.7", false],
    ["13.2.0", ">=12 <14", true],
    ["11.9.9", ">=12 <14", false],
  ])("%s in %s is %s", (version, range, expected) => {
    expect(inRange(version, range)).toBe(expected)
  })

  it("reads every peer range of the package, and each holds the installed client", async () => {
    for (const [name, range] of Object.entries(peers)) {
      const version = await installedVersion(process.cwd(), name)
      expect(version, name).toBeDefined()
      expect(inRange(version!, range), name).toBe(true)
    }
  })
})

describe("a client that is missing", () => {
  const failure = (code: string, message: string): string =>
    loadFailure("/a/c.ts", Object.assign(new Error(message), { code }), "v24.0.0", peers)

  it.each([
    ["Cannot find package 'postgres' imported from /a/c.ts", "postgres"],
    ["Cannot find package '@libsql/client' imported from /a/c.ts", "@libsql/client"],
    ["Cannot find module 'mysql2/promise' from '/a/c.ts'", "mysql2"],
  ])("%s", (message, name) => {
    const text = failure("ERR_MODULE_NOT_FOUND", message)
    expect(text).toContain(`\nnpm install "${name}@${peers[name]}"`)
  })

  it("says nothing about a package sumak does not adapt", () => {
    const text = failure(
      "ERR_MODULE_NOT_FOUND",
      "Cannot find package 'dotenv' imported from /a/c.ts",
    )
    expect(text).not.toContain("npm install")
  })

  it("names Bun for a module only Bun has", () => {
    const scheme = "Only URLs with a scheme in: file, data, and node. Received protocol 'bun:'"
    expect(failure("ERR_UNSUPPORTED_ESM_URL_SCHEME", scheme)).toContain("bunx --bun sumak")
    const found = "Cannot find package 'bun' imported from /a/c.ts"
    expect(failure("ERR_MODULE_NOT_FOUND", found)).toContain("bunx --bun sumak")
  })
})

const examine = async (dialect: SQLDialect, driver: Driver, flags = {}) => {
  const io = recordingIo({ cwd: dir })
  const schema = () => defineSchema({ tables: { t: { id: integer() } } })
  const config = cliConfig({
    dialect,
    schema,
    driver: () => driver,
    migrations: join(dir, "migrations"),
  })
  const code = await doctor(await openContext(config, io), flags)
  return { code, out: io.out, err: io.err }
}

const neon = (version = "17.2"): Driver =>
  neonHttpDriver({
    query: async () => ({ rows: [{ version }], rowCount: 1 }),
    transaction: async () => [],
  })

describe("sumak doctor about the driver", () => {
  it("warns about an old client with the range of package.json", async () => {
    install("@neondatabase/serverless", "0.10.4")
    const name = "@neondatabase/serverless"
    const warning = `warning: ${name} 0.10.4 is installed and sumak supports ${peers[name]}; ${installText(name, peers)}\n`
    expect((await examine("pg", neon(), { offline: true })).err).toContain(warning)
    expect((await examine("pg", neon())).err).toContain(warning)

    install("@neondatabase/serverless", "1.2.2")
    expect((await examine("pg", neon())).err).not.toContain("is installed")
  })

  it("knows the client of an adapter, and none for one the runtime brings", () => {
    expect(clientOf("postgresJsDriver")).toBe("postgres")
    expect(clientOf("nodeSqliteDriver")).toBeUndefined()
    expect(clientOf(undefined)).toBeUndefined()
  })

  it("neon-http: says what works, plans nothing and exits 0", async () => {
    const { code, out, err } = await examine("pg", neon())
    expect(code).toBe(0)
    expect(out).toContain("server: 17.2\ndriver: neon-http (no transactions)\n")
    expect(out).toContain("plan: not read, the driver has no transactions\n")
    expect(out).not.toContain("migration lock")
    expect(err).toContain("the other migrate commands need migrate.driver")
  })

  it("d1: the version is not told, and that is no failure", async () => {
    const refuse = async (): Promise<never> => {
      throw new Error("D1_ERROR: not authorized to use function: sqlite_version")
    }
    const statement: D1Statement = { bind: () => statement, all: refuse, run: refuse }
    const driver = d1Driver({ prepare: () => statement, batch: refuse })
    const { code, out, err } = await examine("sqlite", driver)
    expect(code).toBe(0)
    expect(out).toContain("server: does not tell its version\ndriver: d1 (no transactions)\n")
    expect(err).toContain("wrangler d1 execute")
  })

  it("a driver that cannot pin a connection still gets its plan", async () => {
    const driver: Driver = mockDriver("sqlite", {
      connection: "single",
      query: async (text: string) =>
        text.includes("sqlite_version") ? [{ version: "3.50.0" }] : [],
      execute: async () => ({ affected: 0 }),
      transaction: (fn) => fn(driver),
      pin: async () => {
        throw new ConnectionNotSupportedError("a libSQL server")
      },
    })
    const { code, out } = await examine("sqlite", driver)
    expect(code).toBe(0)
    expect(out).toContain("migration lock: not read, the driver cannot pin a connection\n")
    expect(out).toContain("plan: 1 statement\n")
  })
})
