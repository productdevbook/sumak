import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { placeholder } from "../../../src/builder/compiled.ts"
import { integer, text } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { sumak } from "../../../src/sumak.ts"
import { enabled, enginesOf, openEngine } from "./engines.ts"
import type { LiveEngine } from "./engines.ts"

const schema = defineSchema({
  tables: { named_rows: { id: integer().primaryKey(), note: text() } },
})
const KEPT = "SELECT count(*)::int AS n FROM pg_prepared_statements WHERE name LIKE 'sumak\\_%'"

describe.each(enginesOf("pg"))("prepared statements on %s", (name) => {
  let live: LiveEngine
  const open = () => sumak({ dialect: live.dialect, driver: live.driver, schema })
  type Db = ReturnType<typeof open>
  let db: Db

  beforeAll(async () => {
    if (!enabled) return
    live = await openEngine(name, "sumak_live_named", { namedStatements: { max: 20 } })
    db = open()
  })
  beforeEach(async () => {
    if (!enabled) return
    await live.admin("DROP TABLE IF EXISTS named_rows")
    await live.admin("CREATE TABLE named_rows (id int PRIMARY KEY, note text)")
    await live.admin("INSERT INTO named_rows VALUES (1, 'a')")
  })
  afterAll(async () => {
    await live?.close()
  })

  const all = (on: Db) =>
    on
      .selectFrom("named_rows")
      .selectAll()
      .where(({ named_rows }) => named_rows.id.eq(placeholder("id")))
      .toCompiled<{ id: number }>()
  const kept = async (on: Db) => (await on.executeCompiled({ sql: KEPT, params: [] }))[0]!.n

  it.skipIf(!enabled)("a connection keeps max statements and no more", async () => {
    await db.connection(async (conn) => {
      for (let i = 0; i < 60; i++) {
        const query = conn
          .selectFrom("named_rows")
          .select(({ named_rows }) => ({ [`id${i}`]: named_rows.id }))
          .toCompiled<{}>()
        expect(await query.many({})).toEqual([{ [`id${i}`]: 1 }])
      }
      expect(await kept(conn)).toBe(20)
    })
  })

  it.skipIf(!enabled)("a changed table is read again without an error", async () => {
    await db.connection(async (conn) => {
      const query = all(conn)
      expect(await query.many({ id: 1 })).toEqual([{ id: 1, note: "a" }])
      await live.admin("ALTER TABLE named_rows ALTER COLUMN note TYPE varchar(10)")
      await live.admin("ALTER TABLE named_rows ALTER COLUMN id TYPE bigint")
      expect(await query.many({ id: 1 })).toHaveLength(1)
      expect(await query.many({ id: 1 })).toHaveLength(1)
    })
  })

  it.skipIf(!enabled)("in a transaction the error stands, and the next one works", async () => {
    await db.connection(async (conn) => {
      const query = all(conn)
      await query.many({ id: 1 })
      await live.admin("ALTER TABLE named_rows ALTER COLUMN id TYPE bigint")
      const failed = conn.transaction((trx) => all(trx).many({ id: 1 }))
      await expect(failed).rejects.toMatchObject({ nativeCode: "0A000" })
      const again = await conn.transaction((trx) => all(trx).many({ id: 1 }))
      expect(again).toHaveLength(1)
    })
  })
})
