import { afterEach, describe, expect, it } from "vitest"

import { sql } from "../../src/query/sql.ts"
import { setUnsafeWarnHandler } from "../../src/security.ts"

afterEach(() => {
  setUnsafeWarnHandler(undefined)
})

describe("sql.unsafe is audited like the other escape hatches", () => {
  it("reports the fragment to the unsafe-usage handler", () => {
    const events: { kind: string; argument: string; stack: string }[] = []
    setUnsafeWarnHandler((e) => events.push(e))
    sql.unsafe("age > 18")
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: "unsafeRawExpr", argument: "age > 18" })
    expect(typeof events[0]!.stack).toBe("string")
  })

  it("stays silent without a handler", () => {
    expect(() => sql.unsafe("x")).not.toThrow()
  })

  it("takes the expression type as a parameter", () => {
    const predicate = sql.unsafe<boolean>("age > 18")
    expect(predicate.node).toEqual({ type: "raw", sql: "age > 18", params: [] })
  })
})
