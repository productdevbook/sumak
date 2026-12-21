import { afterAll, beforeAll, expect, it } from "vitest"

import { tuple } from "../../../src/pg.ts"
import { not, val } from "../../../src/query/expression.ts"
import { integer, text } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { describeLive, openLive, openPglite } from "../emulation.ts"
import type { Live } from "../emulation.ts"

const schema = defineSchema({
  tables: {
    er_rows: { id: integer().notNull(), a: integer(), b: integer(), c: text() },
  },
})

describeLive("tuple comparisons", ["mssql"], (engine) => {
  let live: Live
  let pg: Live

  beforeAll(async () => {
    pg = await openPglite(schema)
    live = await openLive(engine, "sumak_emulation_rows", schema)
    const cells = ["NULL", "1", "2"]
    const rows = cells.flatMap((a) =>
      cells.flatMap((b) => ["NULL", "'x'", "'y'"].map((c) => `${a}, ${b}, ${c}`)),
    )
    for (const target of [pg, live]) {
      await target.exec(
        "CREATE TABLE er_rows (id int NOT NULL, a int, b int, c varchar(9))",
        `INSERT INTO er_rows VALUES ${rows.map((row, id) => `(${id}, ${row})`).join(", ")}`,
      )
    }
  })
  afterAll(() => live.close())

  const ids = (target: Live, predicate: (r: any) => any) =>
    target.db
      .selectFrom("er_rows")
      .select("id")
      .where(({ er_rows }: any) => predicate(er_rows))
      .orderBy("id")
      .many()
  const same = async (predicate: (r: any) => any) => {
    expect(await ids(live, predicate)).toEqual(await ids(pg, predicate))
    const negated = (r: any) => not(predicate(r))
    expect(await ids(live, negated)).toEqual(await ids(pg, negated))
  }
  const one = val(1) as any
  const missing = val(null as unknown as number).cast<number>("integer") as any

  it.each(["eq", "neq", "gt", "gte", "lt", "lte"] as const)(
    "%s keeps the same rows, with NULLs on both sides and under NOT",
    async (method) => {
      await same((r) => (tuple(r.a, r.b) as any)[method](tuple(one, one)))
      await same((r) => (tuple(r.a, r.b) as any)[method](tuple(one, missing)))
      await same((r) => (tuple(r.a, r.b) as any)[method](tuple(missing, one)))
      await same((r) => (tuple(r.a, r.b) as any)[method](tuple(r.b, r.a)))
      await same((r) => (tuple(r.a, r.b, r.c) as any)[method](tuple(one, one, val("x"))))
    },
  )

  it("IN and NOT IN keep the same rows", async () => {
    for (const negate of [false, true]) {
      const list = [
        [1, 1],
        [2, 1],
      ]
      await same((r) => (tuple(r.a, r.b) as any).in(list, { negate }))
      await same((r) => (tuple(r.a, r.b) as any).in([[1, 2]], { negate }))
      await same((r) => (tuple(r.a, r.b) as any).in([[1, missing]], { negate }))
    }
  })
})
