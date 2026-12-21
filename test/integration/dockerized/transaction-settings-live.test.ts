import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { integer } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { sumak } from "../../../src/sumak.ts"
import { enabled, enginesOf, openEngine } from "./engines.ts"
import type { LiveEngine } from "./engines.ts"

const schema = defineSchema({
  tables: { settings_rows: { id: integer().primaryKey(), n: integer().notNull() } },
})

const READ = {
  mysql: "SELECT @app.tenant_id AS tenant, CONNECTION_ID() AS conn",
  mariadb: "SELECT @app.tenant_id AS tenant, CONNECTION_ID() AS conn",
  mssql: "SELECT SESSION_CONTEXT(N'app.tenant_id') AS tenant, @@SPID AS conn",
}

describe.each(enginesOf("mysql", "mariadb", "mssql"))("transactions on %s", (name) => {
  let live: LiveEngine
  const connect = () => sumak({ dialect: live.dialect, driver: live.driver, schema })
  let db: ReturnType<typeof connect>

  beforeAll(async () => {
    if (!enabled) return
    live = await openEngine(name, "sumak_live_settings")
    await live.admin("DROP TABLE IF EXISTS settings_rows")
    await live.admin("CREATE TABLE settings_rows (id int PRIMARY KEY, n int NOT NULL)")
    db = connect()
  })
  beforeEach(async () => {
    if (!enabled) return
    await live.admin("DELETE FROM settings_rows")
    await live.admin("INSERT INTO settings_rows VALUES (1, 0), (2, 0)")
  })
  afterAll(async () => {
    await live?.close()
  })

  const read = async (on: typeof db) => {
    const sql = READ[name as keyof typeof READ]
    const [row] = await on.executeCompiled({ sql, params: [] })
    const { tenant, conn } = row as { tenant: unknown; conn: unknown }
    return { tenant: tenant === null ? null : String(tenant), conn: Number(conn) }
  }

  it.skipIf(!enabled)("a setting is gone for the next request on the connection", async () => {
    const used = new Map<number, string | null>()
    for (const tenant of ["1", "2"]) {
      const inside = await db.transaction(read, { settings: { "app.tenant_id": tenant } })
      expect(inside.tenant).toBe(tenant)
      used.set(inside.conn, inside.tenant)
    }
    await db
      .transaction(
        async (trx) => {
          const inside = await read(trx)
          used.set(inside.conn, inside.tenant)
          throw new Error("no")
        },
        { settings: { "app.tenant_id": "3" } },
      )
      .catch(() => {})
    // Both connections of the pool at once, so the one the transactions used is among them.
    const after = await Promise.all([db.connection(read), db.connection(read)])
    expect(after.some(({ conn }) => used.has(conn))).toBe(true)
    expect(after.map(({ tenant }) => tenant)).toEqual([null, null])
  })

  it.skipIf(!enabled)("it is unset on a pinned connection too", async () => {
    await db.connection(async (conn) => {
      const inside = await conn.transaction(read, { settings: { "app.tenant_id": 4 } })
      expect(inside.tenant).toBe("4")
      expect(await read(conn)).toEqual({ tenant: null, conn: inside.conn })
    })
  })

  it.skipIf(!enabled)("retry runs the loser of a deadlock again", async () => {
    const bump = (on: typeof db, id: number) =>
      on
        .update("settings_rows")
        .set(({ settings_rows }) => ({ n: settings_rows.n.add(1) }))
        .where(({ settings_rows }) => settings_rows.id.eq(id))
        .exec()
    const first = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const
    let runs = 0
    const cross = (from: number, to: number) =>
      db.transaction(
        async (trx) => {
          runs++
          await bump(trx, from)
          first[from - 1]!.resolve()
          await first[to - 1]!.promise
          await bump(trx, to)
        },
        { retry: { attempts: 5 } },
      )
    await Promise.all([cross(1, 2), cross(2, 1)])
    expect(runs).toBeGreaterThan(2)
    const rows = await live.admin("SELECT n FROM settings_rows ORDER BY id")
    expect(rows.map((row) => row.n)).toEqual([2, 2])
  })
})
