import { afterAll, beforeAll, it } from "vitest"

import { integer, text } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { describeLive, expectSameRows, openLive, openPglite } from "../emulation.ts"
import type { Live } from "../emulation.ts"

const schema = defineSchema({ tables: { el_rows: { id: integer().notNull(), s: text() } } })

describeLive("case-insensitive LIKE", ["mysql", "mariadb", "mssql"], (engine) => {
  let live: Live
  let pg: Live

  beforeAll(async () => {
    pg = await openPglite(schema)
    live = await openLive(engine, "sumak_emulation_like", schema)
    const column = {
      mysql: "varchar(50) COLLATE utf8mb4_bin",
      mariadb: "varchar(50) COLLATE utf8mb4_bin",
      mssql: "nvarchar(50) COLLATE Latin1_General_CS_AS",
    }[engine]
    for (const target of [pg, live]) {
      await target.exec(
        `CREATE TABLE el_rows (id int NOT NULL, s ${target === live ? column : "text"})`,
      )
      await target.db
        .insertInto("el_rows")
        .values(
          ["Alice", "ALICE", "alba", "Bob", "Жук", "ЖУК", "жаба", "50%_Off", "50xyoff", null].map(
            (s, id) => ({ id, s }),
          ),
        )
        .exec()
    }
  })
  afterAll(() => live.close())

  it.each([
    ["AL%", {}],
    ["%ICE", {}],
    ["жУ%", {}],
    ["b_B", {}],
    ["50!%!_O%", { escape: "!" }],
    ["al%", { negate: true }],
  ])("matches %s %j", async (pattern, opts) => {
    await expectSameRows(live, pg, (db) =>
      db
        .selectFrom("el_rows")
        .select("s")
        .where(({ el_rows }: any) => el_rows.s.like(pattern, { insensitive: true, ...opts }))
        .orderBy("id"),
    )
  })
})
