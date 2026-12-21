import { afterEach, describe, expect, it } from "vitest"

import { sumak } from "../../../src/index.ts"
import { integer } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { enabled, enginesOf, openEngine } from "./engines.ts"
import type { EngineName, LiveEngine } from "./engines.ts"

const schema = defineSchema({ tables: { unused: { id: integer().primaryKey() } } })

const SETTING: Record<EngineName, { set: string; read: string }> = {
  pg: {
    set: "SET application_name = 'sumak_init'",
    read: "SELECT current_setting('application_name') AS v",
  },
  mysql: { set: "SET @sumak_init = 'sumak_init'", read: "SELECT @sumak_init AS v" },
  mariadb: { set: "SET @sumak_init = 'sumak_init'", read: "SELECT @sumak_init AS v" },
  mssql: {
    set: "EXEC sp_set_session_context 'sumak_init', 'sumak_init'",
    read: "SELECT CAST(SESSION_CONTEXT(N'sumak_init') AS nvarchar(50)) AS v",
  },
}

describe.each(enginesOf("pg", "mysql", "mariadb", "mssql"))("init on %s", (name) => {
  let live: LiveEngine | undefined
  afterEach(async () => {
    await live?.close()
    live = undefined
  })

  it.skipIf(!enabled)("sets every connection up before its first statement", async () => {
    let calls = 0
    const { set, read } = SETTING[name]
    live = await openEngine(name, "sumak_live_init", {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      init: (connection: any) => {
        calls++
        return (name === "mssql" ? connection.request() : connection).query(set)
      },
    })
    const { driver } = live
    const db = sumak({ dialect: live.dialect, driver, schema })
    const value = async (on: { query: typeof driver.query } = driver) =>
      (await on.query(read, []))[0]!.v
    expect(await Promise.all([value(), value(), value(), value()])).toEqual(
      Array.from({ length: 4 }, () => "sumak_init"),
    )
    expect(await driver.transaction!((tx) => value(tx), {})).toBe("sumak_init")
    expect(await db.connection((conn) => value(conn.driver()))).toBe("sumak_init")
    expect(calls).toBeGreaterThan(0)
    expect(calls).toBeLessThanOrEqual(2)
  })
})
