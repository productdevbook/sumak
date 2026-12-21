import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { count } from "../../src/pg.ts"
import { integer } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { describeLive, openLive, openPglite, openSqlite } from "./emulation.ts"
import type { Live } from "./emulation.ts"

const schema = defineSchema({
  tables: { et_rows: { id: integer().notNull(), score: integer(), team: integer() } },
})
const queries: Record<string, (db: any) => any> = {
  "a tie at the limit": (db) =>
    db
      .selectFrom("et_rows")
      .select("id")
      .orderBy("score", "DESC", "LAST")
      .limit(2, { withTies: true }),
  "no tie": (db) =>
    db
      .selectFrom("et_rows")
      .select("id")
      .orderBy("score", "DESC", "LAST")
      .limit(1, { withTies: true }),
  "two keys and a filter": (db) =>
    db
      .selectFrom("et_rows")
      .select("id", "score")
      .where(({ et_rows }: any) => et_rows.id.gt(1))
      .orderBy("score", "ASC", "FIRST")
      .orderBy("team")
      .limit(1, { withTies: true }),
  groups: (db) =>
    db
      .selectFrom("et_rows")
      .select(({ et_rows }: any) => ({ team: et_rows.team, n: count() }))
      .groupBy("team")
      .orderBy("n", "DESC", "LAST")
      .limit(1, { withTies: true }),
}
const byKey = (a: unknown, b: unknown) => JSON.stringify(a).localeCompare(JSON.stringify(b))
const DATA = [
  "CREATE TABLE et_rows (id int NOT NULL, score int, team int)",
  "INSERT INTO et_rows VALUES (1, 9, 1), (2, 7, 1), (3, 7, 2), (4, 7, 2), (5, 1, 3), (6, NULL, 3), (7, NULL, 4), (8, NULL, 3)",
]

/** Tied rows come in any order. */
async function sameRows(target: Live, pg: Live, query: (db: any) => any): Promise<void> {
  const got = await query(target.db).many()
  const want = await query(pg.db).many()
  expect(want.length).toBeGreaterThan(0)
  expect([...got].sort(byKey)).toEqual([...want].sort(byKey))
}

function suite(open: () => Promise<Live>): void {
  let target: Live
  let pg: Live

  beforeAll(async () => {
    pg = await openPglite(schema)
    target = await open()
    for (const live of [pg, target]) await live.exec(...DATA)
  })
  afterAll(() => target.close())

  it.each(Object.keys(queries))("returns the rows of PostgreSQL: %s", async (name) => {
    await sameRows(target, pg, queries[name]!)
  })
}

describe("WITH TIES on sqlite", () => suite(() => openSqlite(schema)))

describeLive("WITH TIES", ["mysql", "mariadb", "mssql"], (engine) =>
  suite(() => openLive(engine, "sumak_emulation_ties", schema)),
)
