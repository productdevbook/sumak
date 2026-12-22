import { Database } from "bun:sqlite"
import { describe, expect, it } from "bun:test"

import { bunSqliteDriver } from "../../src/drivers/bun-sqlite.ts"
import type { BunSqliteDriverOptions, BunSqliteStatement } from "../../src/drivers/bun-sqlite.ts"
import { sqliteChecks } from "./sqlite-checks.ts"

describe("bunSqliteDriver", () => {
  for (const { name, run } of sqliteChecks(() => new Database(":memory:"), bunSqliteDriver)) {
    it(name, run)
  }

  it("finalizes every statement it prepared", async () => {
    const db = new Database(":memory:")
    const statements: BunSqliteStatement[] = []
    const driver = bunSqliteDriver(
      {
        exec: (sql) => db.exec(sql),
        prepare(sql) {
          const statement = db.prepare(sql)
          statements.push(statement)
          return statement
        },
        close: () => db.close(),
      },
      { statementCache: 1 },
    )
    await driver.query("SELECT 1 AS n", [])
    await driver.query("SELECT 2 AS n", [])
    expect(() => statements[0]!.all()).toThrow()
    expect(statements[1]!.all()).toEqual([{ n: 2 }])
    for await (const row of driver.stream!("SELECT 1 AS n UNION SELECT 2", [])) {
      expect(row).toEqual({ n: 1 })
      break
    }
    expect(() => statements[2]!.all()).toThrow()
    await driver.close!()
    expect(() => statements[1]!.all()).toThrow()
  })

  it("init gets the Database of bun:sqlite", async () => {
    const options: BunSqliteDriverOptions<Database> = {
      init: (db) => void db.query("CREATE TABLE made (n INTEGER)").run(),
    }
    const driver = bunSqliteDriver(new Database(":memory:"), options)
    expect(await driver.query("SELECT n FROM made", [])).toEqual([])
  })
})
