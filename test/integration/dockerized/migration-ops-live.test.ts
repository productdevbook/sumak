import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

import { doctor } from "../../../src/cli/commands/doctor.ts"
import { openContext } from "../../../src/cli/context.ts"
import { mysqlDialect } from "../../../src/dialect/mysql.ts"
import type { Dialect } from "../../../src/dialect/types.ts"
import type { Driver } from "../../../src/driver/types.ts"
import { integer, varchar } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { defineTable } from "../../../src/schema/table.ts"
import { quoteIdentifier } from "../../../src/utils/identifier.ts"
import { cliConfig, recordingIo } from "../../cli/cli-config.ts"
import type { AnySchema } from "../../cli/cli-config.ts"
import { migrationsHarness, rejection } from "../../cli/migrations-harness.ts"
import { engines } from "./file-engines.ts"
import type { Pool } from "./file-engines.ts"

/** `LIVE_MIGRATION_OPS=mysql:3307,mssql:1434,pg:5433`: the engines to run on and their ports. */
const { env } = process as unknown as { env: Record<string, string | undefined> }
const targets = (env.LIVE_MIGRATION_OPS ?? "").split(",").filter((t) => t !== "")
const DATABASE = "sumak_ops"
const SHADOW = "sumak_ops_shadow"

describe.skipIf(targets.length > 0)("migration commands on live servers", () => {
  it.skip("needs LIVE_MIGRATION_OPS", () => {})
})

const [A, B] = ["20261218143000", "20261218143001"]
const make = (columns: Record<string, any> = {}) =>
  defineSchema({
    tables: {
      mo_posts: defineTable(
        "mo_posts",
        {
          id: integer().primaryKey(),
          title: varchar(40).notNull().defaultTo("x"),
          n: integer(),
          ...columns,
        },
        { indexes: [{ name: "ix_mo_title", columns: ["title"] }] },
      ),
    },
  })

if (targets.length > 0) {
  const h = migrationsHarness(vi)

  for (const target of targets) {
    const [name, port] = target.split(":") as [string, string]
    const engine = engines[name]!
    const dialect = engine.dialect().name

    describe(`migration commands on ${name}`, () => {
      const pools: Pool[] = []
      const open = async (database?: string): Promise<Driver> => {
        const pool = await engine.connect(Number(port), database)
        pools.push(pool)
        return pool.driver
      }
      let driver: Driver
      let shadow: Driver
      const live = (schema: AnySchema) =>
        h.config(dialect, schema, () => driver, { migrate: { shadow: () => shadow } })
      const run = (schema: AnySchema, sub: string, flags = {}) => h.run(live(schema), sub, flags)
      const tables = async (on: Driver = driver): Promise<string[]> =>
        (await engine.introspect(on)).tables.map((t) => t.name)
      const dropAll = async (): Promise<void> => {
        for (const on of [driver, shadow]) {
          for (const table of ["mo_posts", "mo_hand", "sumak_migrations"]) {
            await on.execute(`DROP TABLE IF EXISTS ${table}`, [])
          }
        }
      }
      const q = (id: string): string => quoteIdentifier(id, dialect)

      beforeAll(async () => {
        const admin = await engine.connect(Number(port))
        await engine.createDatabase(admin.driver, DATABASE)
        await engine.createDatabase(admin.driver, SHADOW)
        await admin.close()
        driver = await open(DATABASE)
        shadow = await open(SHADOW)
      })
      beforeEach(dropAll)
      afterAll(async () => {
        if (shadow !== undefined) await dropAll()
        for (const pool of pools) await pool.close()
      })

      it("doctor prints the facts, sees the lock of another session and leaves nothing", async () => {
        const examine = async (value: Dialect = engine.dialect()) => {
          const io = recordingIo()
          const config = cliConfig({
            dialect: value,
            schema: () => make(),
            driver: () => driver,
            migrations: h.dir,
          })
          const code = await doctor(await openContext(config, io), {})
          return { code, out: io.out, err: io.err }
        }
        const {
          engine: product,
          version: { raw },
        } = engine.dialect()
        const first = await examine()
        expect(first.err).toBe("")
        expect(first.code).toBe(0)
        const lines = first.out.split("\n")
        expect(lines[0]).toBe(`dialect: ${product} (version ${raw}, assumed)`)
        expect(lines[1]).toMatch(/^server: \d+\.\d+/)
        expect(lines.slice(2, 5)).toEqual([
          `driver: ${{ pg: "pg", mysql: "mysql2", mssql: "mssql", sqlite: "" }[dialect]} (pooled)`,
          `namespace: ${{ pg: "public", mysql: DATABASE, mssql: "dbo", sqlite: "" }[dialect]}`,
          "migration lock: free",
        ])
        expect(lines[5]).toMatch(/^plan: \d+ statements?$/)
        expect(lines[6]).toBe("migration files: none")
        expect(await tables()).toEqual([])

        await run(make(), "push")
        expect((await examine()).out).toContain("migration lock: free\nplan: no changes\n")

        const [take, release] = {
          pg: [
            "SELECT pg_advisory_lock(hashtext('sumak-migrate'))",
            "SELECT pg_advisory_unlock(hashtext('sumak-migrate'))",
          ],
          mysql: ["SELECT GET_LOCK('sumak-migrate', 0)", "SELECT RELEASE_LOCK('sumak-migrate')"],
          mssql: [
            "EXEC sp_getapplock @Resource = 'sumak-migrate', @LockMode = 'Exclusive', @LockOwner = 'Session'",
            "EXEC sp_releaseapplock @Resource = 'sumak-migrate', @LockOwner = 'Session'",
          ],
          sqlite: ["", ""],
        }[dialect] as [string, string]
        await driver.pin!(async (holder) => {
          await holder.query(take, [])
          try {
            const held = await examine()
            expect(held.code).toBe(0)
            expect(held.out).toContain("migration lock: held by another session\n")
          } finally {
            await holder.query(release, [])
          }
        }, {})

        if (dialect === "mysql") {
          const flavor = product === "mariadb" ? "mysql" : "mariadb"
          const other = await examine(mysqlDialect({ flavor }))
          expect(other.err).toContain("warning: the server is ")
        }
      })

      it("check --against live lists what was changed by hand", async () => {
        await h.generate(live(make()), "first")
        await run(make(), "up")
        expect(await run(make(), "check", { against: "live" })).toBe(0)
        expect(h.stdout).toBe("1 checked\n")

        await driver.execute("CREATE INDEX ix_mo_x ON mo_posts (n)", [])
        await driver.execute("CREATE TABLE mo_hand (id int NOT NULL)", [])
        await driver.execute(
          dialect === "pg" ? "DROP INDEX ix_mo_title" : "DROP INDEX ix_mo_title ON mo_posts",
          [],
        )
        expect(await run(make(), "check", { against: "live" })).toBe(2)
        expect(h.stdout.trimEnd().split("\n").sort()).toEqual([
          "index ix_mo_title is missing in live",
          "index ix_mo_x exists only in live",
          "table mo_hand exists only in live",
        ])

        await driver.execute(
          "DROP INDEX ix_mo_x".concat(dialect === "pg" ? "" : " ON mo_posts"),
          [],
        )
        await driver.execute("ALTER TABLE mo_posts DROP COLUMN n", [])
        expect(await run(make(), "check", { against: "live" })).toBe(2)
        expect(h.stdout).toContain("column mo_posts.n is missing in live\n")

        await h.generate(live(make({ body: varchar(9) })), "add_body")
        const error = await rejection(run(make(), "check", { against: "live" }))
        expect(error.message).toContain(`  - pending ${B}_add_body.sql`)
      })

      it.runIf(engine.dialect().transactionalDdl)("verify rolls back what it ran", async () => {
        await h.generate(live(make()), "first")
        expect(await run(make(), "verify")).toBe(0)
        expect(h.stdout).toBe("1 rehearsed\n")
        expect(await tables()).toEqual([])

        h.write(`${B}_bad.sql`, "INSERT INTO mo_nowhere (id) VALUES (1);\n")
        await run(make(), "hash")
        expect(await run(make(), "verify")).toBe(1)
        expect(h.stderr).toContain(`error: step 1/1 of ${B}_bad.sql failed: `)
        expect(h.stderr).toMatch(/\n {2}.*mo_nowhere/)
        expect(await tables()).toEqual([])
        const history = await driver.query(
          "SELECT table_name AS name FROM information_schema.tables WHERE table_name = 'sumak_migrations'",
          [],
        )
        expect(history).toEqual([])
      })

      it.runIf(engine.dialect().transactionalDdl)(
        "verify counts the rows a generated file fails on",
        async () => {
          await h.generate(live(make()), "first")
          await run(make(), "up")
          await driver.execute("INSERT INTO mo_posts (id, title, n) VALUES (1, 'a', NULL)", [])
          const required = make({ n: integer().notNull() })
          await h.generate(live(required), "next")
          expect(await run(required, "verify")).toBe(1)
          expect(h.stderr).toContain(
            `error: ${B}_next.sql: cannot make mo_posts.n NOT NULL: 1 row has a NULL in it.`,
          )
          await driver.execute("UPDATE mo_posts SET n = 1", [])
          expect(await run(required, "verify")).toBe(0)
          expect(h.stdout).toBe("1 rehearsed\n")
        },
      )

      it.runIf(engine.dialect().transactionalDdl)(
        "verify stops at a file that would commit",
        async () => {
          await h.generate(live(make()), "first")
          h.write(`${B}_commits.sql`, "CREATE TABLE mo_hand (id int);\nCOMMIT;\n")
          await run(make(), "hash")
          expect(await run(make(), "verify")).toBe(0)
          expect(h.stdout).toBe("1 rehearsed\n")
          expect(h.stderr).toContain(`not rehearsed: ${B}_commits.sql\n`)
          expect(await tables()).toEqual([])
        },
      )

      it.runIf(dialect === "mysql")(
        "verify --shadow reads the shadow and not the configured namespace",
        async () => {
          await h.generate(live(make()), "first")
          const config = { ...live(make()), namespace: DATABASE }
          expect(await h.run(config, "verify", { shadow: true })).toBe(0)
        },
      )

      it.runIf(dialect === "mysql")("verify refuses a server whose DDL commits", async () => {
        await h.generate(live(make()), "first")
        expect((await rejection(run(make(), "verify"))).message).toBe(
          "cannot rehearse: mysql DDL commits",
        )
        expect(await tables()).toEqual([])
      })

      it("verify --shadow applies the files to an empty database", async () => {
        await h.generate(live(make()), "first")
        expect(await run(make(), "verify", { shadow: true })).toBe(0)
        expect(h.stdout).toBe("1 rehearsed\n")
        expect(await tables(shadow)).toEqual(["mo_posts"])
        expect(await tables()).toEqual([])
        expect((await rejection(run(make(), "verify", { shadow: true }))).message).toMatch(
          /has the table "(mo_posts|sumak_migrations)"/,
        )

        await dropAll()
        expect(await run(make({ body: varchar(9) }), "verify", { shadow: true })).toBe(2)
        expect(h.stdout).toContain(q("body"))
      })

      it("baseline adopts a populated database", async () => {
        await run(make(), "push")
        await driver.execute("INSERT INTO mo_posts (id, title) VALUES (1, 'a')", [])
        expect(await run(make(), "baseline")).toBe(0)
        expect(h.stdout).toBe("1 applied\n")
        expect(h.files()).toEqual([`${A}_baseline.sql`])
        await run(make(), "plan")
        expect(h.stdout).toBe("-- no changes\n")
        await run(make(), "baseline")
        expect(h.stdout).toBe("0 applied\n")
        await run(make(), "up")
        expect(h.stdout).toBe("0 applied\n")
        expect(await driver.query("SELECT id, title FROM mo_posts", [])).toEqual([
          { id: 1, title: "a" },
        ])
      })

      it("squash moves the history along and makes the same database", async () => {
        const last = make({ body: varchar(9) })
        await h.generate(live(make()), "first")
        await h.generate(live(last), "add_body")
        await run(last, "up")
        const whole = await engine.introspect(driver)

        await run(last, "squash", { through: B })
        await run(last, "up")
        expect(h.stdout).toBe("0 applied\n")
        expect(await driver.query("SELECT id, name FROM sumak_migrations", [])).toEqual([
          { id: B, name: `${B}_baseline.sql` },
        ])
        expect(await engine.introspect(driver)).toEqual(whole)

        await dropAll()
        await run(last, "up")
        expect(h.stdout).toBe("1 applied\n")
        expect(await engine.introspect(driver)).toEqual(whole)
      })
    })
  }
}
