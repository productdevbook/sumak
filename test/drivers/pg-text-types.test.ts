import { describe, expect, it } from "vitest"

import { pgDriver } from "../../src/drivers/pg.ts"
import type { PgStatement } from "../../src/drivers/pg.ts"

type Parse = (value: string) => unknown

function client(extra: Record<string, unknown> = {}) {
  const calls: (string | PgStatement)[] = []
  const own: Parse = (value) => `own:${value}`
  return {
    calls,
    query(sent: string | PgStatement) {
      calls.push(sent)
      return Promise.resolve({ rows: [], rowCount: 0 })
    },
    getTypeParser: (oid: number): Parse => (oid === 20 ? own : (value) => `std:${value}`),
    ...extra,
  }
}

const typesOf = (call: string | PgStatement) => (call as PgStatement).types!

describe("pgDriver reads timestamp, date and interval as text", () => {
  it("sends per-query type parsers that return the text for those three oids", async () => {
    const c = client()
    await pgDriver(c).query("select 1", [])
    const types = typesOf(c.calls[0]!)
    for (const oid of [1114, 1082, 1186, 1115, 1182, 1187])
      expect(types.getTypeParser(oid)("2024-01-01")).toBe("2024-01-01")
  })

  it("falls back to the client's own parsers for every other type", async () => {
    const c = client()
    await pgDriver(c).query("select 1", [])
    const types = typesOf(c.calls[0]!)
    expect(types.getTypeParser(20)("5")).toBe("own:5")
    expect(types.getTypeParser(1184)("x")).toBe("std:x")
  })

  it("keeps the statement name when one is given", async () => {
    const c = client()
    await pgDriver(c).query("select 1", [], { statementName: "s1" })
    expect(c.calls[0]).toMatchObject({ name: "s1", text: "select 1", values: [] })
    expect(typesOf(c.calls[0]!)).toBeDefined()
  })

  it("builds the parsers of a pool from a client made with its options", async () => {
    class Made {
      static options: unknown
      constructor(options: unknown) {
        Made.options = options
      }
      getTypeParser(oid: number): Parse {
        return (value) => `made:${oid}:${value}`
      }
    }
    const calls: (string | PgStatement)[] = []
    const pool = {
      options: { max: 3 },
      Client: Made,
      query(sent: string | PgStatement) {
        calls.push(sent)
        return Promise.resolve({ rows: [], rowCount: 0 })
      },
    }
    await pgDriver(pool).query("select 1", [])
    expect(Made.options).toEqual({ max: 3 })
    expect(typesOf(calls[0]!).getTypeParser(1700)("1")).toBe("made:1700:1")
    expect(typesOf(calls[0]!).getTypeParser(1114)("1")).toBe("1")
  })

  it("sends a plain query when the client has no parsers to fall back to", async () => {
    const calls: unknown[][] = []
    await pgDriver({
      query(...args: unknown[]) {
        calls.push(args)
        return Promise.resolve({ rows: [], rowCount: 0 })
      },
    } as never).query("select 1", [])
    expect(calls).toEqual([["select 1", []]])
  })
})
