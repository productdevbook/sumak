import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { pgDialect } from "../../../src/dialect/pg.ts"
import { sumak } from "../../../src/sumak.ts"
import { LIMITS, play, tablesOf } from "../dml-scenarios.ts"
import { live, mariadbJob, openMssql, openPglite } from "./dml-live.ts"
import type { Engine } from "./dml-live.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env

describe.skipIf(!live || mariadbJob)(
  "UPDATE and DELETE with a limit give the PostgreSQL rows on SQL Server",
  () => {
    let reference: Engine
    let engine: Engine

    beforeAll(async () => {
      reference = await openPglite("em_lim")
      engine = await openMssql("em_lim")
    })

    afterAll(async () => {
      await engine?.close()
      await reference?.close()
    })

    it.each(LIMITS)("$name", async (scenario) => {
      const want = await play(reference.db, reference.t, scenario)
      expect(await play(engine.db, engine.t, scenario)).toEqual(want)
    })
  },
)

describe.skipIf(!live || mariadbJob)("two sessions on PostgreSQL", () => {
  it("a limited UPDATE takes different rows in each session", async () => {
    const pg = (await import("pg" as string)) as {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      Pool: new (config: unknown) => any
    }
    const pool = new pg.Pool({
      host: "127.0.0.1",
      port: Number(env?.LIVE_PG_PORT ?? 5433),
      user: "postgres",
      password: "sumak",
      database: "postgres",
      max: 3,
    })
    const { t, schema, create, drop } = tablesOf("em_two")
    const first = await pool.connect()
    const second = await pool.connect()
    try {
      for (const statement of [...drop, ...create]) await pool.query(statement)
      await pool.query(
        `INSERT INTO ${t.jobs} SELECT i, i, 'new' FROM generate_series(1, 6) AS g (i)`,
      )
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const db = sumak({ dialect: pgDialect(), schema }) as any
      const take = db
        .update(t.jobs)
        .set({ state: "run" })
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .where((s: any) => s[t.jobs].state.eq("new"))
        .orderBy("pri")
        .limit(2)
        .returning("job_id")
        .toSQL()
      const ids = (result: { rows: { job_id: number }[] }) =>
        result.rows.map((r) => r.job_id).sort((a, b) => a - b)
      await first.query("BEGIN")
      await second.query("BEGIN")
      const one = ids(await first.query(take.sql, [...take.params]))
      const waiting = second.query(take.sql, [...take.params])
      await first.query("COMMIT")
      const two = ids(await waiting)
      await second.query("COMMIT")
      expect(one).toEqual([1, 2])
      expect(two).toEqual([3, 4])
      const { rows } = await pool.query(
        `SELECT job_id FROM ${t.jobs} WHERE state = 'run' ORDER BY job_id`,
      )
      expect(ids({ rows })).toEqual([1, 2, 3, 4])
    } finally {
      first.release()
      second.release()
      for (const statement of drop) await pool.query(statement)
      await pool.end()
    }
  })
})
