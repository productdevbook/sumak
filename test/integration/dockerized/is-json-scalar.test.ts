import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { integer, text } from "../../../src/schema/column.ts"
import { defineSchema } from "../../../src/schema/define-schema.ts"
import { liveVersions } from "../../helpers/live-server.ts"
import { describeLive, openLive } from "../emulation.ts"
import type { Live } from "../emulation.ts"

const schema = defineSchema({ tables: { ij_rows: { id: integer().notNull(), v: text() } } })

const VALID = ["1", '"a"', "null", "true", " -1.5e3 ", '{"a":"~"}', "[1,2]"]
const INVALID = ["", "a", "TRUE", "01", "1,2", '1,"b":2', "1],[2", '"', '"a', "[1,]", "1}"]

describeLive("IS JSON", ["mssql"], () => {
  const server = Number(liveVersions.mssql ?? 2022)
  describe.each([2019, 2022].filter((version) => version <= server))(
    "printed for %s",
    (version) => {
      let live: Live

      beforeAll(async () => {
        live = await openLive("mssql", `sumak_is_json_${version}`, schema, { version })
        await live.exec("CREATE TABLE ij_rows (id int NOT NULL, v nvarchar(max))")
        await live.db
          .insertInto("ij_rows")
          .values([...VALID, ...INVALID, null].map((v, id) => ({ id, v })))
          .exec()
      })
      afterAll(() => live.close())

      const values = async (negate: boolean) => {
        const rows = await live.db
          .selectFrom("ij_rows")
          .select("v")
          .where(({ ij_rows }: any) => ij_rows.v.isJson({ negate }))
          .orderBy("id")
          .many()
        return rows.map((r: { v: string }) => r.v)
      }

      it("accepts every JSON value, scalars included", async () => {
        await expect(values(false)).resolves.toEqual(VALID)
        await expect(values(true)).resolves.toEqual(INVALID)
      })
    },
  )
})
