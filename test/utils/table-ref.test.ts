import { describe, expect, it } from "vitest"

import { parseTableRef } from "../../src/utils/table-ref.ts"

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
