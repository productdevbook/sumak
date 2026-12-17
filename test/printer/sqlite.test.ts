import { describe, expect, it } from "vitest"

import { col, eq, param, star } from "../../src/ast/expression.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { SqlitePrinter } from "../../src/printer/sqlite.ts"
import { insertNode, selectNode } from "../helpers/nodes.ts"

describe("SqlitePrinter", () => {
  const printer = new SqlitePrinter()

  it("uses ? parameter style", () => {
    const node = { ...selectNode("users", "id"), where: eq(col("id"), param(0, 42)) }
    const result = printer.print(node)
    expect(result.sql).toContain("?")
    expect(result.params).toEqual([42])
  })

  it("uses double-quote identifiers", () => {
    const node = selectNode("users", "name")
    const result = printer.print(node)
    expect(result.sql).toContain('"name"')
    expect(result.sql).toContain('"users"')
  })

  it("throws on FOR UPDATE", () => {
    const node = { ...selectNode("users", "id"), lock: { mode: "UPDATE" as const } }
    expect(() => printer.print(node)).toThrow(UnsupportedDialectFeatureError)
  })

  it("supports INSERT with RETURNING", () => {
    const node = { ...insertNode("users", ["name"], "Alice"), returning: [star()] }
    const result = printer.print(node)
    expect(result.sql).toContain("RETURNING *")
  })

  it("supports ON CONFLICT", () => {
    const node = {
      ...insertNode("users", ["email"], "alice@example.com"),
      onConflict: { columns: ["email"], action: "nothing" as const },
    }
    const result = printer.print(node)
    expect(result.sql).toContain("ON CONFLICT")
    expect(result.sql).toContain("DO NOTHING")
  })
})
