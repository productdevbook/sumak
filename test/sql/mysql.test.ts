import { describe, expect, it } from "vitest"

import { integer } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { mysqlSqlFiles } from "../../src/sql/mysql/index.ts"
import { describerFor } from "./describer.ts"

const schema = defineSchema({ tables: { users: { id: integer().primaryKey() } } })

/** Describes on a server that knows the one column, and keeps what it is asked. */
async function open(mode = "ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES") {
  const asked: string[] = []
  const id = {
    name: "id",
    schema: `sumak_describe_${"0".repeat(16)}`,
    orgTable: "users",
    orgName: "id",
    columnType: 3,
    columnLength: 11,
    characterSet: 63,
    flags: 1,
  }
  const answer = (sql: string): object[] => {
    if (sql.startsWith("SELECT VERSION()")) return [{ version: "9.4.0", mode }]
    if (sql.includes("setup_instruments")) return [{ 1: 1 }]
    if (sql.includes("GET_LOCK")) return [{ locked: 1 }]
    return []
  }
  const connection = {
    query(sql: string, done: (error: unknown, rows: object[]) => void) {
      asked.push(sql)
      done(null, answer(sql))
    },
    prepare: (_sql: string, done: (error: unknown, statement: unknown) => void) =>
      done(null, { columns: [id], close: () => {} }),
    on: () => {},
    end: (done: () => void) => done(),
    destroy: () => {},
  }
  const on = await describerFor(mysqlSqlFiles, schema, {
    url: "mysql://localhost",
    load: async () => ({ createConnection: () => connection }),
  })
  return { on, asked }
}

describe("describing on a MySQL server", () => {
  it.each([
    ["SELECT id FROM users", "START TRANSACTION READ ONLY"],
    ["WITH a AS (SELECT id FROM users) SELECT id FROM users", "START TRANSACTION READ ONLY"],
    ["SELECT id FROM users FOR UPDATE", "START TRANSACTION"],
    ["DELETE FROM users", "START TRANSACTION"],
  ])("explains %s in a transaction that is rolled back", async (statement, begin) => {
    const { on, asked } = await open()
    asked.length = 0
    await on.describe(statement)
    expect(asked).toEqual([
      begin,
      `EXPLAIN ${statement}`,
      expect.stringContaining("metadata_locks"),
      "ROLLBACK",
    ])
  })

  it.each(["ANSI_QUOTES", "NO_BACKSLASH_ESCAPES"])(
    "refuses a server that reads a statement in another way: %s",
    async (mode) => {
      await expect(open(`STRICT_TRANS_TABLES,${mode}`)).rejects.toMatchObject({
        option: "url",
        message: expect.stringContaining(`has ${mode} in its sql_mode`),
      })
    },
  )
})
