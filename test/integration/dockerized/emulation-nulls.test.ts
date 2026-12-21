import { afterAll, beforeAll, expect, it } from "vitest"

import { rowNumber, stringAgg, sum } from "../../../src/pg.ts"
import { integer, text } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { describeLive, expectSameRows, openLive, openPglite } from "../emulation.ts"
import type { Live } from "../emulation.ts"

const schema = defineSchema({
  tables: { en_rows: { id: integer().notNull(), x: integer(), s: text() } },
})

describeLive("NULLS FIRST / LAST", ["mysql", "mariadb", "mssql"], (engine) => {
  let live: Live
  let pg: Live

  beforeAll(async () => {
    pg = await openPglite(schema)
    live = await openLive(engine, "sumak_emulation_nulls", schema)
    for (const target of [pg, live]) {
      await target.exec(
        "CREATE TABLE en_rows (id int NOT NULL, x int, s varchar(9))",
        "INSERT INTO en_rows VALUES (1, 3, 'a'), (2, NULL, 'b'), (3, 1, 'c'), (4, NULL, 'd'), (5, 3, 'e')",
      )
    }
  })
  afterAll(() => live.close())

  const keys = [
    ["ASC NULLS FIRST", (x: any) => x.asc().nullsFirst()],
    ["ASC NULLS LAST", (x: any) => x.asc().nullsLast()],
    ["DESC NULLS FIRST", (x: any) => x.desc().nullsFirst()],
    ["DESC NULLS LAST", (x: any) => x.desc().nullsLast()],
  ] as const

  it.each(keys)("sorts a SELECT by %s", async (_name, key) => {
    await expectSameRows(live, pg, (db) =>
      db
        .selectFrom("en_rows")
        .select("id")
        .orderBy(({ en_rows }: any) => key(en_rows.x))
        .orderBy("id"),
    )
    await expectSameRows(live, pg, (db) =>
      db
        .selectFrom("en_rows")
        .select("id")
        .orderBy(({ en_rows }: any) => key(en_rows.x.add(1)))
        .orderBy("id"),
    )
  })

  it.each(keys)("sorts a window and an aggregate by %s", async (_name, key) => {
    const numbered = async (target: Live) => {
      const rows = await target.db
        .selectFrom("en_rows")
        .select(({ en_rows }: any) => ({
          id: en_rows.id,
          n: rowNumber().over({ orderBy: [key(en_rows.x), en_rows.id.asc()] }),
        }))
        .orderBy("id")
        .many()
      return rows.map((r: any) => [r.id, Number(r.n)])
    }
    expect(await numbered(live)).toEqual(await numbered(pg))
    await expectSameRows(live, pg, (db) =>
      db.selectFrom("en_rows").select(({ en_rows }: any) => ({
        s: stringAgg(en_rows.s, ",").orderBy(key(en_rows.x), en_rows.id.asc()),
      })),
    )
  })

  it("sorts by an output alias of an aggregate", async () => {
    await expectSameRows(live, pg, (db) =>
      db
        .selectFrom("en_rows")
        .select(({ en_rows }: any) => ({ s: en_rows.s, total: sum(en_rows.x) }))
        .groupBy("s")
        .orderBy("total", "DESC", "FIRST")
        .orderBy("s"),
    )
  })
})
