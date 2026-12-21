import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { RECURSIVE_CHANGES, RECURSIVE_INSERT, play } from "../dml-scenarios.ts"
import { live, mariadbJob, openMysql, openPglite } from "./dml-live.ts"
import type { Engine } from "./dml-live.ts"

describe.skipIf(!live)("a recursive CTE in a write on MySQL or MariaDB", () => {
  let reference: Engine
  let engine: Engine

  beforeAll(async () => {
    reference = await openPglite("em_rec")
    engine = await openMysql("em_rec")
  })

  afterAll(async () => {
    await engine?.close()
    await reference?.close()
  })

  it(RECURSIVE_INSERT.name, async () => {
    const want = await play(reference.db, reference.t, RECURSIVE_INSERT)
    expect(await play(engine.db, engine.t, RECURSIVE_INSERT)).toEqual(want)
  })

  // MariaDB takes WITH in front of UPDATE and DELETE from 13.0.
  it.skipIf(mariadbJob).each(RECURSIVE_CHANGES)("$name", async (scenario) => {
    const want = await play(reference.db, reference.t, scenario)
    expect(await play(engine.db, engine.t, scenario)).toEqual(want)
  })
})
