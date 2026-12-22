import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import type { Driver, Row } from "../../src/driver/types.ts"
import { readLiveSchema } from "../../src/migrate/live.ts"
import { planMigration } from "../../src/migrate/runner.ts"
import { ColumnBuilder } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"
import { mockDriver } from "../helpers/driver.ts"

const tables = { t: { id: new ColumnBuilder("int", { isPrimaryKey: true, isNotNull: true }) } }

interface Options {
  liveTables: string[]
  failOn?: RegExp
  transaction?: boolean
}

function mysqlMock(opts: Options) {
  const log: string[] = []
  const handle = async (sql: string): Promise<Row[]> => {
    log.push(sql)
    if (opts.failOn?.test(sql)) throw new Error("boom")
    if (/SELECT DATABASE\(\)/.test(sql)) return [{ db: "app" }]
    if (/information_schema\.tables/.test(sql)) return opts.liveTables.map((name) => ({ name }))
    if (/^SHOW FULL COLUMNS/.test(sql)) {
      return [{ Field: "id", Type: "int", Null: "NO", Default: null, Extra: "" }]
    }
    if (sql.startsWith("SHOW INDEX")) {
      return [
        {
          Non_unique: 0,
          Key_name: "PRIMARY",
          Seq_in_index: 1,
          Column_name: "id",
          Collation: "A",
          Sub_part: null,
          Index_type: "BTREE",
          Expression: null,
        },
      ]
    }
    if (sql.startsWith("SHOW CREATE TABLE")) return [{ "Create Table": "CREATE TABLE x (id int)" }]
    return []
  }
  const driver: Driver = mockDriver("mysql", {
    query: (sql) => handle(sql),
    execute: async (sql) => {
      await handle(sql)
      return { affected: 0 }
    },
  })
  if (opts.transaction !== false) driver.transaction = (fn) => fn(driver)
  return { driver, log }
}

function mssqlMock(opts: Options) {
  const log: string[] = []
  let created = false
  const handle = async (sql: string): Promise<Row[]> => {
    log.push(sql)
    if (opts.failOn?.test(sql)) throw new Error("boom")
    if (sql.startsWith("CREATE TABLE")) created = true
    const names = [...opts.liveTables, ...(created ? ["__sumak_t_t"] : [])]
    if (
      /FROM sys\.tables t\s+JOIN sys\.schemas s ON s\.schema_id = t\.schema_id\s+JOIN sys\.columns c/.test(
        sql,
      )
    ) {
      return names.map((tbl) => ({
        tbl,
        name: "id",
        type_name: "int",
        max_length: 4,
        precision: 10,
        scale: 0,
        is_nullable: false,
        is_identity: false,
        dflt: null,
      }))
    }
    if (/FROM sys\.key_constraints/.test(sql)) {
      return names.map((tbl) => ({ tbl, name: `PK_${tbl}`, kind: "PK", col: "id", ord: 1 }))
    }
    return []
  }
  const driver: Driver = mockDriver("mssql", {
    query: (sql) => handle(sql),
    execute: async (sql) => {
      await handle(sql)
      return { affected: 0 }
    },
    transaction: async (fn) => {
      log.push("BEGIN")
      try {
        const result = await fn(driver)
        log.push("COMMIT")
        return result
      } catch (err) {
        log.push("ROLLBACK")
        throw err
      }
    },
  })
  return { driver, log }
}

describe("readLiveSchema on MySQL", () => {
  const read = (opts: Options) => {
    const { driver, log } = mysqlMock(opts)
    const db = sumak({ dialect: mysqlDialect(), driver, schema: defineSchema({ tables }) })
    return { log, run: () => readLiveSchema(db, tables) }
  }

  it("treats a database without tables as before, without touching it", async () => {
    const { run, log } = read({ liveTables: [] })
    expect(await run()).toEqual({ before: {}, removals: [], warnings: [] })
    expect(log.some((s) => /CREATE|DROP/.test(s))).toBe(false)
  })

  it("compares each live table with a temporary table, then drops it", async () => {
    const { run, log } = read({ liveTables: ["t"] })
    const live = await run()
    expect(live.removals).toEqual([])
    expect(live.warnings).toEqual([])
    expect(Object.keys((live.before as { tables: object }).tables)).toEqual(["t"])
    const create = log.findIndex((s) => s.startsWith("CREATE TEMPORARY TABLE `__sumak_t_t`"))
    const drop = log.findLastIndex((s) => s === "DROP TEMPORARY TABLE IF EXISTS `__sumak_t_t`")
    expect(create).toBeGreaterThan(-1)
    expect(drop).toBeGreaterThan(create)
    expect(log.some((s) => /^CREATE (?!TEMPORARY)/.test(s))).toBe(false)
  })

  it("lists a live table the schema does not contain as a removal", async () => {
    const { run } = read({ liveTables: ["t", "legacy"] })
    expect((await run()).removals).toEqual(["table legacy"])
  })

  it("drops the temporary tables and rethrows when reading fails", async () => {
    const { run, log } = read({ liveTables: ["t"], failOn: /^SHOW FULL COLUMNS FROM `app`/ })
    await expect(run()).rejects.toThrow("boom")
    expect(log.at(-1)).toBe("DROP TEMPORARY TABLE IF EXISTS `__sumak_t_t`")
  })

  it("drops the temporary tables when creating them fails half way", async () => {
    const { run, log } = read({ liveTables: ["t"], failOn: /^CREATE TEMPORARY TABLE/ })
    await expect(run()).rejects.toThrow("boom")
    expect(log.at(-1)).toBe("DROP TEMPORARY TABLE IF EXISTS `__sumak_t_t`")
  })

  it("needs a driver with transaction() once there is something to compare", async () => {
    const { run } = read({ liveTables: ["t"], transaction: false })
    await expect(run()).rejects.toThrow(
      /^readLiveSchema on mysql needs a driver with `transaction\(\)`/,
    )
  })
})

describe("readLiveSchema on SQL Server", () => {
  const read = (opts: Options) => {
    const { driver, log } = mssqlMock(opts)
    const db = sumak({ dialect: mssqlDialect(), driver, schema: defineSchema({ tables }) })
    return { log, run: () => readLiveSchema(db, tables) }
  }

  it("treats a database without tables as before and rolls back", async () => {
    const { run, log } = read({ liveTables: [] })
    expect(await run()).toEqual({ before: {}, removals: [], warnings: [] })
    expect(log).toContain("ROLLBACK")
    expect(log.some((s) => s.startsWith("CREATE"))).toBe(false)
  })

  it("creates prefixed scratch tables inside the transaction and always rolls back", async () => {
    const { run, log } = read({ liveTables: ["t"] })
    const live = await run()
    expect(live.removals).toEqual([])
    expect(live.warnings).toEqual([])
    expect(Object.keys((live.before as { tables: object }).tables)).toEqual(["t"])
    const begin = log.indexOf("BEGIN")
    const create = log.findIndex((s) => s.startsWith("CREATE TABLE [__sumak_t_t]"))
    expect(create).toBeGreaterThan(begin)
    expect(log.indexOf("ROLLBACK")).toBeGreaterThan(create)
    expect(log).not.toContain("COMMIT")
  })

  it("lists a live table the schema does not contain as a removal", async () => {
    const { run } = read({ liveTables: ["t", "legacy"] })
    expect((await run()).removals).toEqual(["table legacy"])
  })

  it("rolls back and rethrows when creating the scratch tables fails", async () => {
    const { run, log } = read({ liveTables: ["t"], failOn: /^CREATE TABLE/ })
    await expect(run()).rejects.toThrow("boom")
    expect(log.at(-1)).toBe("ROLLBACK")
  })
})

describe("renames on SQL Server", () => {
  it("are made in what was read, also in checks, and never on the table", async () => {
    const log: string[] = []
    let created = false
    const sides = (): [string, string][] => [
      ["users", "fullname"],
      ...(created ? ([["__sumak_t_people", "name"]] as [string, string][]) : []),
    ]
    const checkOf = (tbl: string, col: string) => ({
      tbl,
      name: `${tbl.startsWith("__sumak_t_") ? "__sumak_t_" : ""}short`,
      def: `(len([${col}])<(9) AND [${col}]<>'[fullname]')`,
    })
    const handle = async (text: string): Promise<Row[]> => {
      log.push(text)
      if (text.startsWith("CREATE TABLE")) created = true
      if (/FROM sys\.check_constraints/.test(text)) return sides().map((s) => checkOf(...s))
      if (/FROM sys\.indexes/.test(text)) {
        return sides().map(([tbl, col]) => ({
          tbl,
          name: "ix_long",
          is_unique: false,
          type_desc: "NONCLUSTERED",
          pred: null,
          col,
          descending: false,
        }))
      }
      if (/sys\.types ty/.test(text)) {
        return sides().map(([tbl, name]) => ({
          tbl,
          name,
          type_name: "nvarchar",
          max_length: 100,
          precision: 0,
          scale: 0,
          is_nullable: false,
          is_identity: false,
          dflt: null,
        }))
      }
      return []
    }
    const driver: Driver = mockDriver("mssql", {
      query: (text) => handle(text),
      execute: async (text) => {
        await handle(text)
        return { affected: 0 }
      },
      transaction: (fn) => fn(driver),
    })
    const desired = {
      people: defineTable(
        "people",
        { name: new ColumnBuilder("nvarchar(50)", { isNotNull: true }) },
        {
          constraints: {
            checks: [{ name: "short", expression: "len(name) < 9 AND name <> '[fullname]'" }],
          },
          indexes: [{ name: "ix_long", columns: ["name"] }],
        } as never,
      ),
    }
    const renames = { tables: { users: "people" }, columns: { "people.fullname": "name" } }
    const db = sumak({
      dialect: mssqlDialect(),
      driver,
      schema: defineSchema({ tables: desired } as never),
    })
    const live = await readLiveSchema(db, desired as never, { renames })
    expect(live.removals).toEqual([])
    const { steps } = planMigration(db, live.before, desired as never, { renames })
    expect(steps.map((s) => s.sql)).toEqual([
      "EXEC sp_rename N'users', N'people'",
      "ALTER TABLE [people] DROP CONSTRAINT [short]",
      "EXEC sp_rename N'people.fullname', N'name', N'COLUMN'",
      "ALTER TABLE [people] ADD CONSTRAINT [short] CHECK (len(name) < 9 AND name <> '[fullname]')",
    ])
    expect(created).toBe(true)
    expect(log.filter((text) => /sp_rename|\bALTER\b/.test(text))).toEqual([])
  })
})
