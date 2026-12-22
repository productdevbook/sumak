import { writeFileSync } from "node:fs"

import { describe, expect, it, vi } from "vitest"

import { doctor } from "../../src/cli/commands/doctor.ts"
import type { CliEnvironment } from "../../src/cli/config.ts"
import { openContext } from "../../src/cli/context.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import type { Driver } from "../../src/driver/types.ts"
import { betterSqlite3Driver } from "../../src/drivers/better-sqlite3.ts"
import { integer, serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { mockDriver } from "../helpers/driver.ts"
import { cliConfig, noDatabase, recordingIo, ROOT } from "./cli-config.ts"
import { migrationsHarness, openSqlite, posts, sqliteTables } from "./migrations-harness.ts"

const h = migrationsHarness(vi)

const examine = async (config: CliEnvironment, flags = {}) => {
  const io = recordingIo()
  const code = await doctor(await openContext(config, io), flags)
  return { code, out: io.out.split("\n").slice(0, -1), err: io.err }
}

describe("sumak doctor on SQLite", () => {
  it("prints the facts and writes nothing", async () => {
    const db = openSqlite()
    const [{ version }] = db.prepare("SELECT sqlite_version() AS version").all() as [
      { version: string },
    ]
    const config = h.config("sqlite", posts(), () => betterSqlite3Driver(db))
    const facts = [
      "dialect: sqlite (version 3.45, assumed)",
      `server: ${version}`,
      "driver: better-sqlite3 (single connection)",
      "namespace: main",
      "migration lock: free",
    ]
    const first = await examine(config)
    expect(first).toEqual({
      code: 0,
      out: [...facts, "plan: 1 statement", "migration files: none"],
      err: "",
    })
    expect(sqliteTables(db)).toEqual([])
    expect(db.prepare("PRAGMA busy_timeout").all()).toEqual([{ timeout: 5000 }])

    await h.run(config, "push")
    expect((await examine(config)).out).toEqual([
      ...facts,
      "plan: no changes",
      "migration files: none",
    ])
    db.close()
  })

  it("counts what loses data, and a likely rename is a warning", async () => {
    const db = openSqlite()
    db.exec("CREATE TABLE posts (id integer PRIMARY KEY NOT NULL, title text NOT NULL, old text)")
    const live = (columns = {}) => h.config("sqlite", posts(columns), () => betterSqlite3Driver(db))
    expect((await examine(live())).out).toContain("plan: 1 statement (1 destructive)")

    const { code, out, err } = await examine(live({ body: text() }))
    expect(code).toBe(0)
    expect(out).toContain("plan: 2 statements (1 destructive)")
    expect(err).toContain("warning: possible rename posts.old -> posts.body; pass --rename")
    db.close()
  })

  it("a lock of another connection is a fact, and exits 0", async () => {
    h.write("keep", "")
    const path = h.path("app.db")
    const [db, other] = [openSqlite(path), openSqlite(path)]
    other.exec("BEGIN IMMEDIATE")
    const config = h.config("sqlite", posts(), () => betterSqlite3Driver(db))
    const { code, out } = await examine(config)
    expect(code).toBe(0)
    expect(out).toContain("migration lock: held by another session")
    expect(out).toContain("plan: not read while another session migrates")
    other.exec("ROLLBACK")
    expect((await examine(config)).out).toContain("migration lock: free")
    db.close()
    other.close()
  })

  it("exits 1 when the plan fails, and still checks the files", async () => {
    const db = openSqlite()
    db.exec("CREATE TABLE posts (id integer PRIMARY KEY NOT NULL, title text NOT NULL)")
    const next = posts({ slug: text().notNull() })
    const { code, out, err } = await examine(
      h.config("sqlite", next, () => betterSqlite3Driver(db)),
    )
    expect(code).toBe(1)
    expect(out.at(-1)).toBe("migration files: none")
    expect(err).toContain('error: "posts"."slug" is NOT NULL with no default')
    db.close()
  })
})

/** A driver that answers the version query and refuses the rest. */
const server = (dialect: Dialect, version: string): Driver =>
  mockDriver(dialect.name, {
    connection: "single",
    query: async (sql: string) => {
      if (!/version/i.test(sql)) throw new Error("no more")
      return [{ version }]
    },
    execute: async () => ({ affected: 0 }),
  })

describe("the server and the driver", () => {
  it.each<[Dialect, string, string]>([
    [
      pgDialect({ version: 17 }),
      "16.4",
      "the server is older than the PostgreSQL 17 of the dialect",
    ],
    [
      pgDialect(),
      "14.2 (Debian 14.2-1)",
      "the server is older than PostgreSQL 15, the oldest version sumak supports",
    ],
    [mssqlDialect({ version: 2022 }), "15.0.4420.2", "SQL Server 2022"],
    [mysqlDialect(), "11.4.2-MariaDB", 'mysqlDialect({ flavor: "mariadb" })'],
    [mysqlDialect({ flavor: "mariadb" }), "9.7.0", "the server is MySQL, and the dialect has"],
  ])("warns, case %#", async (dialect, version, message) => {
    const driver = () => server(dialect, version)
    const { out, err } = await examine(cliConfig({ dialect, schema: () => posts(), driver }))
    expect(out).toContain(`server: ${version}`)
    expect(out).toContain("driver: custom (single connection)")
    expect(err).toContain("warning: ")
    expect(err).toContain(message)
  })

  it.each<[Dialect, string]>([
    [pgDialect({ version: 17 }), "17.0"],
    [pgDialect({ version: 17 }), "18beta1"],
    [mysqlDialect({ flavor: "mariadb" }), "5.5.5-10.11.6-MariaDB"],
    [mssqlDialect({ version: 2022 }), "17.0.1"],
  ])("does not warn when the server is new enough, case %#", async (dialect, version) => {
    const driver = () => server(dialect, version)
    const { err } = await examine(cliConfig({ dialect, schema: () => posts(), driver }))
    expect(err).not.toContain("warning: ")
  })

  it("names the version of the dialect without assumed when it is given", async () => {
    const dialect = sqliteDialect({ version: "3.50" })
    const config = cliConfig({ dialect, schema: () => posts() })
    expect((await examine(config, { offline: true })).out[0]).toBe("dialect: sqlite (version 3.50)")
  })

  it("exits 1 with the first line of a refused connection, and checks the files", async () => {
    const refuse = async (): Promise<never> => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:5432\nsecond line")
    }
    const driver = () => mockDriver("pg", { connection: "single", query: refuse, execute: refuse })
    expect(await examine(h.config("pg", posts(), driver))).toEqual({
      code: 1,
      out: ["dialect: pg (version 15, assumed)", "migration files: none"],
      err: "error: cannot connect: connect ECONNREFUSED 127.0.0.1:5432\n",
    })
  })
})

describe("a connection string in an error", () => {
  const url = "postgres://app:hunter2@db:5432/x"

  it.each([{}, { verbose: true }])("is shown without its password, with %j", async (flags) => {
    const refuse = async (): Promise<never> => {
      throw new Error(`cannot reach ${url}`)
    }
    const driver = () => mockDriver("pg", { connection: "single", query: refuse, execute: refuse })
    const { code, out, err } = await examine(h.config("pg", posts(), driver), flags)
    expect(code).toBe(1)
    expect(err).toContain("cannot reach postgres://***@db:5432/x")
    expect(out.join("\n") + err).not.toContain("hunter2")
  })
})

describe("sumak doctor --offline", () => {
  const offline = { offline: true }

  it("sends nothing", async () => {
    const config = h.config("pg", posts(), () => noDatabase("pg"), { namespace: "app" })
    expect(await examine(config, offline)).toEqual({
      code: 0,
      out: [
        "dialect: pg (version 15, assumed)",
        "driver: custom (single connection)",
        "namespace: app",
        "tables: 1",
        "migration files: none",
      ],
      err: "",
    })
  })

  it("needs no driver", async () => {
    const db = sumak({ dialect: pgDialect(), schema: posts() })
    const { code, out } = await examine({ db, migrations: h.dir }, offline)
    expect(code).toBe(0)
    expect(out.slice(1, 3)).toEqual(["driver: none", "namespace: default"])
    const online = await examine({ db, migrations: h.dir })
    expect(online.code).toBe(1)
    expect(online.err).toContain("the sumak instance of the config has no driver")
  })

  it("checks the files, the snapshots and the schema", async () => {
    await h.generate(h.config("pg", posts()), "add_posts")
    const same = await examine(h.config("pg", posts()), offline)
    expect(same).toMatchObject({ code: 0, err: "" })
    expect(same.out.at(-1)).toBe("migration files: 1 checked")

    for (const column of [text(), text().notNull()]) {
      const changed = await examine(h.config("pg", posts({ slug: column })), offline)
      expect(changed.code).toBe(0)
      expect(changed.err).toContain("warning: the schema has changes no migration file makes")
    }

    h.write(h.files()[0]!, "SELECT 1;\n")
    const edited = await examine(h.config("pg", posts()), offline)
    expect(edited.code).toBe(1)
    expect(edited.err).toContain(h.files()[0])
  })

  it("exits 1 for a schema the dialect cannot create", async () => {
    const schema = defineSchema({
      tables: { t: { id: integer().primaryKey(), n: serial() } },
    })
    const { code, err } = await examine(h.config("sqlite", schema), offline)
    expect(code).toBe(1)
    expect(err).toMatch(/^error: /)
  })

  it("is a command of the CLI", async () => {
    h.write("keep", "")
    const src = `${ROOT}/src`
    writeFileSync(
      h.path("sumak.config.mjs"),
      `import { sqliteDialect } from "${src}/dialect/sqlite.ts"
import { defineSchema } from "${src}/schema/define-schema.ts"
import { sumak } from "${src}/sumak.ts"
export default { db: sumak({ dialect: sqliteDialect(), schema: defineSchema({ tables: {} }) }) }
`,
    )
    expect(await h.cli(["doctor", "--offline"], { cwd: h.dir })).toBe(0)
    expect(h.stdout).toContain("tables: 0\n")
  })
})
