import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { upper } from "../../../src/query/functions.ts"
import { sumak } from "../../../src/sumak.ts"
import { GROUP_CASES, GROUP_TABLE, groupSchema } from "../computed-group-cases.ts"
import { enabled, enginesOf, openEngine } from "./engines.ts"
import type { LiveEngine } from "./engines.ts"

describe.each(enginesOf("pg", "mysql", "mariadb", "mssql"))(
  "GROUP BY a computed field on %s",
  (name) => {
    let live: LiveEngine
    const mysql = name === "mysql" || name === "mariadb"

    beforeAll(async () => {
      if (!enabled) return
      live = await openEngine(name, "sumak_live_computed_group")
      for (const statement of GROUP_TABLE) await live.admin(statement)
    })
    afterAll(async () => {
      await live?.close()
    })

    it.skipIf(!enabled).each(Object.entries(GROUP_CASES))("%s", (_case, run) =>
      run({ dialect: live.dialect, driver: live.driver }),
    )

    it.skipIf(!enabled || !mysql)("prepares with parameters, in every form", async () => {
      const db = sumak({ dialect: live.dialect, schema: groupSchema })
      const people = db.selectFrom("cg_people")
      await live.admin("SET SESSION sql_mode = 'ONLY_FULL_GROUP_BY'")
      for (const query of [
        people.select("full").groupBy("full"),
        people.groupBy("full").select("full"),
        people.orderBy("full").select("full").distinct(),
        people
          .select("full")
          .select(({ cg_people: p }) => ({ loud: upper(p.full) }))
          .groupBy("full")
          .having(({ cg_people: p }) => p.full.neq("nobody"))
          .orderBy(({ cg_people: p }) => upper(p.full).desc()),
      ]) {
        const { sql, params } = query.toSQL()
        await live.admin(
          `SET ${params.map((value, i) => `@v${i} = '${String(value)}'`).join(", ")}`,
        )
        await live.admin(`PREPARE grouped FROM '${sql}'`)
        const rows = await live.admin(
          `EXECUTE grouped USING ${params.map((_, i) => `@v${i}`).join(", ")}`,
        )
        expect(rows.map((r) => r["full"]).toSorted()).toEqual(["Ada Lovelace", "Grace Hopper"])
      }
    })
  },
)
