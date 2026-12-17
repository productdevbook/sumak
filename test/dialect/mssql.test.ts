import { describe, expect, it } from "vitest"

import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { selectNode } from "../helpers/nodes.ts"

describe("mssqlDialect", () => {
  it("creates a dialect with name mssql", () => {
    const dialect = mssqlDialect()
    expect(dialect.name).toBe("mssql")
  })

  it("creates a MssqlPrinter", () => {
    const dialect = mssqlDialect()
    const printer = dialect.createPrinter()
    const result = printer.print(selectNode("users", "id"))
    expect(result.sql).toContain("[id]")
    expect(result.sql).toContain("[users]")
  })
})
