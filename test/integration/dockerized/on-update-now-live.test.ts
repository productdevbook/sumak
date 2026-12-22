import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { sql } from "../../../src/index.ts"
import { generateSchemaCode } from "../../../src/introspect/generate.ts"
import { introspectMysql } from "../../../src/introspect/mysql.ts"
import { readLiveSchema } from "../../../src/migrate/live.ts"
import { applyMigration, planMigration } from "../../../src/migrate/runner.ts"
import { integer, timestamp } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { sumak } from "../../../src/sumak.ts"
import { enabled, enginesOf, openEngine } from "./engines.ts"
import type { LiveEngine } from "./engines.ts"

describe.runIf(enabled).each(enginesOf("mysql", "mariadb"))(
  "ON UPDATE CURRENT_TIMESTAMP on %s",
  (name) => {
    let engine: LiveEngine

    beforeAll(async () => {
      engine = await openEngine(name, "sumak_on_update_now")
    })
    afterAll(() => engine?.close())
    beforeEach(async () => {
      await engine.admin("DROP TABLE IF EXISTS t")
    })

    const now = sql<Date>`CURRENT_TIMESTAMP`
    const base = timestamp().notNull().defaultTo(now)
    const read = async (at: ReturnType<typeof timestamp> | typeof base) => {
      const schema = defineSchema({
        tables: { t: { id: integer().primaryKey(), n: integer(), at } },
      })
      const db = sumak({ dialect: engine.dialect, driver: engine.driver, schema })
      const live = await readLiveSchema(db, schema)
      return { db, schema, live, plan: planMigration(db, live.before, schema) }
    }
    const push = async (at: Parameters<typeof read>[0]): Promise<void> => {
      const { db, schema, live } = await read(at)
      await applyMigration(db, live.before, schema)
    }
    /** Whether an UPDATE that does not name the column moves it off an old value. */
    const moves = async (): Promise<boolean> => {
      await engine.admin("DELETE FROM t")
      await engine.admin("INSERT INTO t (id, n, at) VALUES (1, 1, '2001-01-01 00:00:00')")
      await engine.admin("UPDATE t SET n = 2")
      const [row] = await engine.admin("SELECT YEAR(at) AS y FROM t")
      return Number(row!.y) > 2001
    }

    it("is created, works and gives no plan again", async () => {
      await push(base.onUpdateNow())
      expect(await moves()).toBe(true)
      const { live, plan } = await read(base.onUpdateNow())
      expect(plan.steps).toEqual([])
      expect(live.warnings).toEqual([])
    })

    it("is put on a column and taken off", async () => {
      await push(base)
      expect(await moves()).toBe(false)
      await push(base.onUpdateNow())
      expect(await moves()).toBe(true)
      await push(base.onUpdateNow(false))
      expect(await moves()).toBe(false)
      expect((await read(base)).live.warnings).toEqual([])
    })

    it("stays when the schema does not say it, also through another change", async () => {
      await engine.admin(
        "CREATE TABLE t (id int PRIMARY KEY, n int, at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6))",
      )
      const { live, plan } = await read(base)
      expect(plan.steps).toEqual([])
      expect(live.warnings).toEqual([
        "t.at has ON UPDATE CURRENT_TIMESTAMP, which the schema does not say; it stays so. Declare .onUpdateNow() to keep it in the schema, or .onUpdateNow(false) to take it off",
      ])
      await push(timestamp())
      expect(await moves()).toBe(true)
      expect((await read(timestamp())).plan.steps).toEqual([])
    })

    it("is read by introspection", async () => {
      await engine.admin(
        "CREATE TABLE t (id int PRIMARY KEY, a datetime(6) NULL ON UPDATE CURRENT_TIMESTAMP(6), b timestamp NULL ON UPDATE CURRENT_TIMESTAMP, c datetime(6))",
      )
      const schema = await introspectMysql(engine.driver)
      const columns = schema.tables.find((t) => t.name === "t")!.columns
      expect(columns.map((c) => c.onUpdateNow === true)).toEqual([false, true, true, false])
      expect(generateSchemaCode(schema)).toContain("a: timestamp().onUpdateNow(),")
    })
  },
)
