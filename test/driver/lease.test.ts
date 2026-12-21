import { describe, expect, it } from "vitest"

import { lease } from "../../src/driver/lease.ts"

describe("lease().cancel()", () => {
  it.each([
    [
      "throws",
      () => {
        throw new Error("no connection")
      },
    ],
    ["rejects", () => Promise.reject(new Error("no connection"))],
    ["resolves", () => Promise.resolve()],
  ] as [string, () => Promise<unknown>][])(
    "is over when the stop %s, and the connection is destroyed",
    async (_name, stop) => {
      const on = lease()
      const statement = Promise.withResolvers<void>()
      on.track(statement.promise, "SELECT 1")
      on.cancel(statement.promise, stop)
      statement.resolve()
      expect(await on.finish()).toBe(true)
      expect(on.cancelling()).toBeUndefined()
    },
  )
})
