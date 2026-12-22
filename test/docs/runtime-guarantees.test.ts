import { existsSync, readFileSync } from "node:fs"
import { posix } from "node:path"

import { describe, expect, it } from "vitest"

import type { Driver } from "../../src/driver/types.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { bunSqlDriver } from "../../src/drivers/bun-sql.ts"
import { bunSqliteDriver } from "../../src/drivers/bun-sqlite.ts"
import { d1Driver } from "../../src/drivers/d1.ts"
import { libsqlDriver } from "../../src/drivers/libsql.ts"
import { mssqlDriver } from "../../src/drivers/mssql.ts"
import { mysql2Driver } from "../../src/drivers/mysql2.ts"
import { neonHttpDriver } from "../../src/drivers/neon-http.ts"
import { nodeSqliteDriver } from "../../src/drivers/node-sqlite.ts"
import { pgDriver } from "../../src/drivers/pg.ts"
import { pgliteDriver } from "../../src/drivers/pglite.ts"
import { postgresJsDriver } from "../../src/drivers/postgres-js.ts"

const PAGE = "docs/runtime-guarantees.md"

const client = { query: async () => ({ rows: [], rowCount: 0 }) }
const pool = { ...client, connect: async () => client, options: {}, Client: class {} }
const connection = { query: async () => [[], []] }

/** What each row of the `cancel` table is made with, in the order of the page. */
const made: [name: string, how: string, driver: Driver][] = [
  ["pgDriver", "a pool", pgDriver(pool as never)],
  ["pgDriver", 'a pool and `cancel: "local"`', pgDriver(pool as never, { cancel: "local" })],
  ["pgDriver", "a client", pgDriver(client as never)],
  [
    "pgDriver",
    "a client and `cancelClient`",
    pgDriver(client as never, { cancelClient: () => ({}) as never }),
  ],
  ["mysql2Driver", "a pool or a connection", mysql2Driver(connection as never)],
  [
    "mysql2Driver",
    "`cancelConnection`",
    mysql2Driver(connection as never, { cancelConnection: () => ({}) as never }),
  ],
  ["mssqlDriver", "a pool", mssqlDriver({ request() {}, transaction() {} } as never)],
  ["betterSqlite3Driver", "a database", betterSqlite3Driver({ prepare() {}, exec() {} } as never)],
  ["nodeSqliteDriver", "a database", nodeSqliteDriver({ prepare() {}, exec() {} } as never)],
  ["bunSqliteDriver", "a database", bunSqliteDriver({ prepare() {}, exec() {} } as never)],
  ["pgliteDriver", "a client", pgliteDriver(client as never)],
  ["postgresJsDriver", "a client", postgresJsDriver({} as never)],
  ["neonHttpDriver", "a client", neonHttpDriver({} as never)],
  [
    "bunSqlDriver",
    "a client of PostgreSQL",
    bunSqlDriver({ options: { adapter: "postgres" } } as never),
  ],
  [
    "bunSqlDriver",
    "a client of MySQL or MariaDB",
    bunSqlDriver({ options: { adapter: "mysql" } } as never),
  ],
  ["d1Driver", "a binding", d1Driver({} as never)],
  ["libsqlDriver", "a client", libsqlDriver({} as never)],
]

interface Table {
  readonly title: string
  readonly rows: readonly (readonly string[])[]
}

const tables: Table[] = readFileSync(PAGE, "utf8")
  .split(/^## /m)
  .slice(1)
  .flatMap((section) => {
    const lines = section.split("\n")
    const rows = lines
      .filter((line) => line.startsWith("|"))
      .slice(2)
      .map((line) =>
        line
          .split("|")
          .slice(1, -1)
          .map((cell) => cell.trim()),
      )
    return rows.length === 0 ? [] : [{ title: lines[0]!, rows }]
  })
const cancelTable = tables.find(({ title }) => title.includes("`cancel`"))!
const events = tables.filter((table) => table !== cancelTable)

const shipped = Object.keys(
  (JSON.parse(readFileSync("package.json", "utf8")) as { exports: Record<string, unknown> })
    .exports,
)
  .filter((entry) => entry.startsWith("./drivers/"))
  .flatMap((entry) => {
    const source = readFileSync(`src/${entry.slice(2)}.ts`, "utf8")
    return [...source.matchAll(/^export function (\w+Driver)[(<]/gm)].map((match) => match[1]!)
  })
  .sort()

const code = (name: string) => `\`${name}\``

/** Whether `file` has a test with this title that is not skipped for good. */
function hasTest(file: string, title: string): boolean {
  const literal = title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const call = new RegExp(`(\\.skip|\\.todo)?\\(\\s*(["'\`])${literal}\\2\\s*,`)
  const found = call.exec(readFileSync(file, "utf8"))
  return found !== null && found[1] === undefined
}

describe(PAGE, () => {
  it("has a table for each of the five events", () => {
    expect(events.map(({ title }) => title)).toEqual([
      "Abort",
      "Timeout",
      "A ROLLBACK that fails",
      "Breaking out of a stream",
      "Returning a connection to the pool",
    ])
  })

  it.each(tables)("has every shipped driver under $title", ({ rows }) => {
    expect(shipped.length).toBeGreaterThan(0)
    expect([...new Set(rows.map(([driver]) => driver))].sort()).toEqual(shipped.map(code))
  })

  it.each(events)("names tests that exist under $title", ({ rows }) => {
    for (const [driver, what, tests] of rows) {
      expect(what, driver).not.toBe("")
      const links = [...tests!.matchAll(/\[([^\]]+)\]\(([^)]+)\)/g)]
      expect(links.length, driver).toBe(tests!.split("<br>").length)
      for (const [, title, target] of links) {
        const file = posix.join("docs", target!)
        expect(existsSync(file), file).toBe(true)
        expect(hasTest(file, title!), `${file}: ${title}`).toBe(true)
      }
    }
  })

  it("has the cancel each driver declares", () => {
    expect(cancelTable.rows).toEqual(
      made.map(([name, how, driver]) => [code(name), how, code(driver.capabilities.cancel)]),
    )
    for (const [name, , driver] of made) expect(driver.name).toBe(name)
  })
})
