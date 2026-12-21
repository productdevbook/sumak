import { afterAll, beforeAll, expect, it } from "vitest"

import { stringAgg } from "../../../src/mysql.ts"
import { scalar } from "../../../src/query/expression.ts"
import { integer, text } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { describeLive, openLive } from "../emulation.ts"
import type { Live } from "../emulation.ts"

const schema = defineSchema({
  tables: { gc_rows: { id: integer().notNull(), body: text() }, gc_out: { body: text() } },
})
const long = ["a", "b", "c"].map((c) => c.repeat(900))

describeLive("STRING_AGG over 1024 bytes", ["mysql", "mariadb"], (engine) => {
  let live: Live
  const joined = () =>
    live.db
      .selectFrom("gc_rows")
      .select(({ gc_rows }: any) => ({ body: stringAgg(gc_rows.body, ",").orderBy(gc_rows.id) }))

  beforeAll(async () => {
    live = await openLive(engine, "sumak_group_concat", schema)
    await live.exec(
      "SET SESSION group_concat_max_len = 1024",
      "CREATE TABLE gc_rows (id int NOT NULL, body longtext)",
      "CREATE TABLE gc_out (body longtext)",
      `INSERT INTO gc_rows VALUES ${long.map((v, i) => `(${i}, '${v}')`).join(", ")}`,
    )
  })
  afterAll(() => live.close())

  it("returns the whole string", async () => {
    await expect(joined().one()).resolves.toEqual({ body: long.join(",") })
    const viaCte = live.db.with("c", joined()).selectFrom("c").select("body")
    await expect(viaCte.one()).resolves.toEqual({ body: long.join(",") })
    const inUnion = live.db.selectFrom("gc_out").select("body").unionAll(joined())
    await expect(inUnion.many()).resolves.toEqual([{ body: long.join(",") }])
  })

  it("writes the whole string", async () => {
    await live.db.insertInto("gc_out").fromSelect(["body"], joined()).exec()
    const written = () => live.db.selectFrom("gc_out").select("body").one()
    await expect(written()).resolves.toEqual({ body: long.join(",") })
    await live.db.update("gc_out").set({ body: "" }).allRows().exec()
    await live.db
      .update("gc_out")
      .set({ body: scalar(joined()) })
      .allRows()
      .exec()
    await expect(written()).resolves.toEqual({ body: long.join(",") })
  })
})
