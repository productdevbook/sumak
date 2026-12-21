import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { SOURCES, play } from "../dml-scenarios.ts"
import { live, mariadbJob, openMssql, openMysql, openPglite } from "./dml-live.ts"
import type { Engine } from "./dml-live.ts"

describe.skipIf(!live)(
  "writes with other sources give the PostgreSQL result on MySQL or MariaDB",
  () => {
    let reference: Engine
    let engine: Engine

    beforeAll(async () => {
      reference = await openPglite("em_src")
      engine = await openMysql("em_src")
    })

    afterAll(async () => {
      await engine?.close()
      await reference?.close()
    })

    it.each(SOURCES)("$name", async (scenario) => {
      const want = await play(reference.db, reference.t, scenario)
      expect(await play(engine.db, engine.t, scenario)).toEqual(want)
    })
  },
)

describe.skipIf(!live || mariadbJob)(
  "writes with other sources give the PostgreSQL result on SQL Server",
  () => {
    let reference: Engine
    let engine: Engine

    beforeAll(async () => {
      reference = await openPglite("em_src")
      engine = await openMssql("em_src")
    })

    afterAll(async () => {
      await engine?.close()
      await reference?.close()
    })

    it.each(SOURCES)("$name", async (scenario) => {
      const want = await play(reference.db, reference.t, scenario)
      expect(await play(engine.db, engine.t, scenario)).toEqual(want)
    })
  },
)
