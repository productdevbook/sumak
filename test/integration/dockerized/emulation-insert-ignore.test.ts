import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { IGNORES, play } from "../dml-scenarios.ts"
import { live, mariadbJob, openMssql, openMysql, openPglite } from "./dml-live.ts"
import type { Engine } from "./dml-live.ts"

describe.skipIf(!live)(
  "onConflict().doNothing() without columns gives the PostgreSQL result on MySQL or MariaDB",
  () => {
    let reference: Engine
    let engine: Engine

    beforeAll(async () => {
      reference = await openPglite("em_ign")
      engine = await openMysql("em_ign")
    })

    afterAll(async () => {
      await engine?.close()
      await reference?.close()
    })

    it.each(IGNORES)("$name", async (scenario) => {
      const want = await play(reference.db, reference.t, scenario)
      expect(await play(engine.db, engine.t, scenario)).toEqual(want)
    })
  },
)

describe.skipIf(!live || mariadbJob)(
  "onConflict().doNothing() without columns gives the PostgreSQL result on SQL Server",
  () => {
    let reference: Engine
    let engine: Engine

    beforeAll(async () => {
      reference = await openPglite("em_ign")
      engine = await openMssql("em_ign")
    })

    afterAll(async () => {
      await engine?.close()
      await reference?.close()
    })

    it.each(IGNORES)("$name", async (scenario) => {
      const want = await play(reference.db, reference.t, scenario)
      expect(await play(engine.db, engine.t, scenario)).toEqual(want)
    })
  },
)
