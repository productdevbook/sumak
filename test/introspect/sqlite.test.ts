import { describe, expect, it } from "vitest"

import { UnsafeInputError } from "../../src/errors.ts"
import { introspectSqlite } from "../../src/introspect/sqlite.ts"
import { mockDriver } from "../helpers/driver.ts"

const listing = (name: string) =>
  mockDriver("sqlite", {
    query: async (sql: string) =>
      sql.includes("FROM sqlite_master") ? [{ name, sql: "CREATE TABLE t (id integer)" }] : [],
    execute: async () => ({ affected: 0 }),
  })

describe("introspectSqlite", () => {
  it("reads a table with a plain name", async () => {
    const { tables } = await introspectSqlite(listing("orders"))
    expect(tables.map((t) => t.name)).toEqual(["orders"])
  })

  it("names the table it refuses to put into a PRAGMA", async () => {
    const reading = introspectSqlite(listing('a"b\nc'))
    await expect(reading).rejects.toThrow(UnsafeInputError)
    await expect(reading).rejects.toThrow('refusing unsafe table name "a\\"b\\nc"')
  })
})
