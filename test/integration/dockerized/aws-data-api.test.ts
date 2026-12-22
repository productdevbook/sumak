import { describe, expect, it } from "vitest"

import { pgDialect } from "../../../src/pg.ts"
import { integer, numeric, text, timestamptz, uuid } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { namedEnum } from "../../../src/schema/named-enum.ts"
import { sumak } from "../../../src/sumak.ts"
import { pgValueChecks } from "../../drivers/pg-client-checks.ts"
import { openDataApi } from "./aws-data-api-client.ts"
import { enabled, enginesOf } from "./engines.ts"

const DATABASE = "sumak_live_data_api"
const status = namedEnum("data_api_status", ["open", "done"])
const schema = defineSchema({
  enums: { status },
  tables: {
    data_api_rows: {
      id: uuid().primaryKey(),
      status: status.column().notNull(),
      amount: numeric(10, 2),
      parent: uuid(),
      tags: text().array(),
      size: integer(),
      at: timestamptz(),
    },
  },
})
const A = "0190f3a4-0000-7000-8000-000000000001"
const B = "0190f3a4-0000-7000-8000-000000000002"

describe.each(enginesOf("pg"))("dataApiDriver in front of %s", () => {
  for (const { name, run } of pgValueChecks(() => openDataApi(DATABASE))) {
    it.skipIf(!enabled)(name, run)
  }

  it.skipIf(!enabled)("casts what meets a column, so uuid, enum and array values fit", async () => {
    const { driver, close } = await openDataApi(DATABASE)
    try {
      await driver.execute("DROP TABLE IF EXISTS data_api_rows", [])
      await driver.execute("DROP TYPE IF EXISTS data_api_status", [])
      await driver.execute("CREATE TYPE data_api_status AS ENUM ('open', 'done')", [])
      await driver.execute(
        "CREATE TABLE data_api_rows (id uuid PRIMARY KEY, status data_api_status NOT NULL, amount numeric(10, 2), parent uuid, tags text[], size int, at timestamptz)",
        [],
      )
      const db = sumak({ dialect: pgDialect(), driver, schema })
      const at = new Date("2026-01-02T03:04:05.678Z")
      const row = { id: A, status: "open", amount: "1.50", parent: null, tags: ["x"], size: 3, at }
      await db
        .insertInto("data_api_rows")
        .values({ ...row, status: "open" })
        .onConflict(["id"])
        .doUpdate({ status: "done" })
        .exec()
      await db
        .insertInto("data_api_rows")
        .values([{ id: B, status: "done", parent: A }], { strategy: "unnest" })
        .exec()
      const read = db.selectFrom("data_api_rows")
      expect(
        await read
          .selectAll()
          .where(({ data_api_rows: t }) => t.id.in([A]))
          .where(({ data_api_rows: t }) => t.status.eq("open"))
          .where(({ data_api_rows: t }) => t.at.eq(at))
          .many(),
      ).toEqual([row])
      expect(
        await read
          .select("id")
          .where(({ data_api_rows: t }) => t.parent.distinctFrom(A))
          .limit(5)
          .many(),
      ).toEqual([{ id: A }])
      const { affected } = await db
        .update("data_api_rows")
        .set({ status: "done", size: null })
        .where(({ data_api_rows: t }) => t.amount.gt("1.25"))
        .exec()
      expect(affected).toBe(1)
    } finally {
      await close()
    }
  })
})
