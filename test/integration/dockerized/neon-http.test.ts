import { describe, expect, it } from "vitest"

import { pgDialect } from "../../../src/pg.ts"
import { integer } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { sumak } from "../../../src/sumak.ts"
import { pgValueChecks } from "../../drivers/pg-client-checks.ts"
import { enabled, enginesOf } from "./engines.ts"
import { openNeonHttp } from "./neon-http-client.ts"

const DATABASE = "sumak_live_neon"

describe.each(enginesOf("pg"))("neonHttpDriver in front of %s", () => {
  for (const { name, run } of pgValueChecks(() => openNeonHttp(DATABASE))) {
    it.skipIf(!enabled)(name, run)
  }

  it.skipIf(!enabled)("a batch runs with the isolation and the access mode asked for", async () => {
    const { driver, close } = await openNeonHttp(DATABASE)
    try {
      const schema = defineSchema({ tables: { neon_rows: { id: integer().primaryKey() } } })
      const db = sumak({ dialect: pgDialect(), driver, schema })
      await driver.execute("DROP TABLE IF EXISTS neon_rows", [])
      await driver.execute("CREATE TABLE neon_rows (id int PRIMARY KEY)", [])
      const show = (name: string) => ({ sql: `SHOW ${name}`, params: [], returnsRows: true })
      const shown = await driver.batch!(
        [
          show("transaction_isolation"),
          show("transaction_read_only"),
          show("transaction_deferrable"),
        ],
        { isolation: "SERIALIZABLE", readOnly: true, deferrable: true },
      )
      expect(shown).toEqual([
        [{ transaction_isolation: "serializable" }],
        [{ transaction_read_only: "on" }],
        [{ transaction_deferrable: "on" }],
      ])
      const add = db.insertInto("neon_rows").values({ id: 1 })
      await expect(db.batch([add], { readOnly: true })).rejects.toMatchObject({
        nativeCode: "25006",
      })
      expect(await db.selectFrom("neon_rows").select("id").many()).toEqual([])
    } finally {
      await close()
    }
  })
})
