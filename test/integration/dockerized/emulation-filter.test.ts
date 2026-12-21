import { afterAll, beforeAll, it } from "vitest"

import { avg, count, max, min, stringAgg, sum } from "../../../src/pg.ts"
import { doublePrecision, integer, text } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { describeLive, expectSameRows, openLive, openPglite } from "../emulation.ts"
import type { Live } from "../emulation.ts"

const schema = defineSchema({
  tables: {
    ef_rows: {
      id: integer().notNull(),
      g: integer(),
      x: integer(),
      f: doublePrecision(),
      s: text(),
    },
  },
})

describeLive("aggregate FILTER", ["mysql", "mariadb", "mssql"], (engine) => {
  let live: Live
  let pg: Live

  beforeAll(async () => {
    pg = await openPglite(schema)
    live = await openLive(engine, "sumak_emulation_filter", schema)
    for (const target of [pg, live]) {
      await target.exec(
        `CREATE TABLE ef_rows (id int NOT NULL, g int, x int, f ${target === live && engine === "mssql" ? "float" : "double precision"}, s varchar(9))`,
        "INSERT INTO ef_rows VALUES (1, 1, 5, 0.5, 'a'), (2, 1, 5, 2.5, 'b'), (3, 1, NULL, 1, 'c'), (4, 2, 9, 4, 'd'), (5, 2, 1, 8, 'e'), (6, 3, 1, 1, 'f'), (7, 3, NULL, NULL, 'g')",
      )
    }
  })
  afterAll(() => live.close())

  it("gives the same rows, also for a group where no row passes", async () => {
    await expectSameRows(live, pg, (db) =>
      db
        .selectFrom("ef_rows")
        .select(({ ef_rows: r }: any) => ({
          g: r.g,
          n: count().filter(r.x.gt(1)),
          values: count(r.x).filter(r.id.lt(7)),
          distinct: count(r.x, { distinct: true }).filter(r.x.gt(1)),
          total: sum(r.x.add(1)).filter(r.x.gt(1)),
          mean: avg(r.f).filter(r.x.gt(1)),
          low: min(r.x).filter(r.x.gt(1)),
          high: max(r.x).filter(r.x.gt(1)),
          names: stringAgg(r.s, ",").orderBy(r.id.asc()).filter(r.x.gt(1)),
        }))
        .groupBy("g")
        .orderBy("g"),
    )
  })

  it("gives the same rows inside OVER", async () => {
    await expectSameRows(live, pg, (db) =>
      db
        .selectFrom("ef_rows")
        .select(({ ef_rows: r }: any) => ({
          id: r.id,
          n: count()
            .filter(r.x.gt(1))
            .over({ partitionBy: [r.g] }),
          high: max(r.x)
            .filter(r.x.gt(1))
            .over({ partitionBy: [r.g], orderBy: [r.id] }),
        }))
        .orderBy("id"),
    )
  })
})
