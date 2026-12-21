import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { UPSERTS, play } from "../dml-scenarios.ts"
import { live, mariadbJob, openMssql, openPglite } from "./dml-live.ts"
import type { Engine } from "./dml-live.ts"

describe.skipIf(!live || mariadbJob)("an upsert gives the PostgreSQL result on SQL Server", () => {
  let reference: Engine
  let engine: Engine

  beforeAll(async () => {
    reference = await openPglite("em_ups")
    engine = await openMssql("em_ups")
  })

  afterAll(async () => {
    await engine?.close()
    await reference?.close()
  })

  it.each(UPSERTS)("$name", async (scenario) => {
    const want = await play(reference.db, reference.t, scenario)
    expect(await play(engine.db, engine.t, scenario)).toEqual(want)
  })

  it("doUpdate with one key twice fails on both and changes nothing", async () => {
    const scenario = {
      name: "duplicate",
      seed: { users: [{ id: 1, name: "ann", total: 1, boss: null }] as [Record<string, unknown>] },
      run: async (db: Engine["db"], t: Engine["t"]) => {
        const q = db
          .insertInto(t.users)
          .values([
            { id: 1, name: "x", total: 1 },
            { id: 1, name: "y", total: 2 },
          ])
          .onConflict(["id"])
          .doUpdate(({ excluded }: { excluded: { name: unknown } }) => ({ name: excluded.name }))
        await expect(q.exec()).rejects.toThrow()
      },
    }
    const want = await play(reference.db, reference.t, scenario)
    expect(await play(engine.db, engine.t, scenario)).toEqual(want)
  })
})
