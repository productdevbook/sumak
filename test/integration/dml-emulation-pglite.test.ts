import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { LIMITS, SOURCES, play } from "./dml-scenarios.ts"
import type { Scenario } from "./dml-scenarios.ts"
import { openPglite } from "./dockerized/dml-live.ts"
import type { Engine } from "./dockerized/dml-live.ts"

const all: readonly Scenario[] = [...SOURCES, ...LIMITS]

const run = async (engine: Engine, name: string) => {
  const scenario = all.find((s) => s.name === name)!
  return (await play(engine.db, engine.t, scenario)) as {
    returned: string[] | undefined
    tables: { users: Record<string, unknown>[]; jobs: Record<string, unknown>[] }
  }
}

describe("the rows a write changes on PGlite", () => {
  let engine: Engine

  beforeAll(async () => {
    engine = await openPglite("em_pg")
  }, 60_000)

  afterAll(async () => {
    await engine?.close()
  })

  const totals: [string, unknown[]][] = [
    ["UPDATE from db.values()", [100, 20, 300]],
    ["UPDATE from a query", [10, 50, null]],
    ["UPDATE from a table and db.values()", [12, 58, null]],
  ]
  it.each(totals)("%s", async (name, want) => {
    const { tables } = await run(engine, name)
    expect(tables.users.map((u) => u.total)).toEqual(want)
  })

  it("UPDATE from the table itself", async () => {
    const { tables } = await run(engine, "UPDATE from the table itself")
    expect(tables.users.map((u) => u.name)).toEqual(["bob", "cat", "cat"])
  })

  const left: [string, number[]][] = [
    ["DELETE using a table", [1, 3]],
    ["DELETE using db.values() and a table", [2, 3]],
    ["DELETE with a join", [2, 3]],
  ]
  it.each(left)("%s", async (name, want) => {
    const { tables } = await run(engine, name)
    expect(tables.users.map((u) => u.id)).toEqual(want)
  })

  it("a limited UPDATE changes exactly the first rows in order", async () => {
    const { returned, tables } = await run(engine, "UPDATE changes the first two rows in order")
    expect(returned).toHaveLength(2)
    expect(tables.jobs.filter((j) => j.state === "run").map((j) => j.job_id)).toEqual([2, 5])
  })

  it("a limited DELETE removes exactly the first rows in order", async () => {
    const { returned, tables } = await run(engine, "DELETE removes the last two rows in order")
    expect(returned).toHaveLength(2)
    expect(tables.jobs.map((j) => j.job_id)).toEqual([2, 3, 5])
  })
})
