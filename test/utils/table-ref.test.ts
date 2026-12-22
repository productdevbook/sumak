import { describe, expect, it } from "vitest"

import { parseTableRef, tableRefOf } from "../../src/utils/table-ref.ts"

describe("parseTableRef rejects quoted identifiers", () => {
  it("double-quoted identifier throws", () => {
    expect(() => parseTableRef('"my.table"')).toThrow(/quoted identifiers are not supported/)
  })

  it("backtick-quoted identifier throws", () => {
    expect(() => parseTableRef("`my.table`")).toThrow(/quoted identifiers are not supported/)
  })

  it("bracket-quoted identifier throws", () => {
    expect(() => parseTableRef("[my.table]")).toThrow(/quoted identifiers are not supported/)
  })

  it("plain schema.table still works", () => {
    expect(parseTableRef("audit.logs")).toEqual({
      type: "table_ref",
      name: "logs",
      schema: "audit",
      alias: undefined,
    })
  })
})

describe("tableRefOf", () => {
  it("has one frozen reference for a table without an alias", () => {
    const ref = tableRefOf("audit.logs")
    expect(ref).toEqual(parseTableRef("audit.logs"))
    expect(Object.isFrozen(ref)).toBe(true)
    expect(tableRefOf("audit.logs")).toBe(ref)
    expect(tableRefOf("logs")).toEqual(parseTableRef("logs"))
  })

  it("makes a reference for each use of an alias", () => {
    const ref = tableRefOf("logs", "l")
    expect(ref).toEqual(parseTableRef("logs", "l"))
    expect(Object.isFrozen(ref)).toBe(true)
    expect(tableRefOf("logs", "l")).not.toBe(ref)
    expect(tableRefOf("logs").alias).toBeUndefined()
  })

  it("refuses the same names every time", () => {
    for (let i = 0; i < 2; i++) expect(() => tableRefOf("a.")).toThrow(/Invalid table identifier/)
  })

  it("holds for more tables than are kept", () => {
    for (let i = 0; i < 600; i++) expect(tableRefOf(`t${i}`).name).toBe(`t${i}`)
  })
})
