import { describe, expect, it } from "vitest"

import { col, eq, param, star } from "../../src/ast/expression.ts"
import { PgPrinter } from "../../src/printer/pg.ts"
import { insertNode, selectNode } from "../helpers/nodes.ts"

describe("PgPrinter", () => {
  const printer = new PgPrinter()

  it("uses $N parameter style", () => {
    const node = { ...selectNode("users", "id"), where: eq(col("id"), param(0, 42)) }
    const result = printer.print(node)
    expect(result.sql).toContain("$1")
    expect(result.params).toEqual([42])
  })

  it("uses double-quote identifiers", () => {
    const node = selectNode("my table", "user name")
    const result = printer.print(node)
    expect(result.sql).toContain('"user name"')
    expect(result.sql).toContain('"my table"')
  })

  it("handles multiple params with correct numbering", () => {
    const node = insertNode("users", ["name", "email", "age"], "Alice", "alice@example.com", 30)
    const result = printer.print(node)
    expect(result.sql).toContain("$1")
    expect(result.sql).toContain("$2")
    expect(result.sql).toContain("$3")
    expect(result.params).toEqual(["Alice", "alice@example.com", 30])
  })

  it("supports RETURNING", () => {
    const node = { ...insertNode("users", ["name"], "Alice"), returning: [star()] }
    const result = printer.print(node)
    expect(result.sql).toContain("RETURNING *")
  })

  it("escapes double quotes in identifiers", () => {
    const node = selectNode("users", 'col"name')
    const result = printer.print(node)
    expect(result.sql).toContain('"col""name"')
  })
})
