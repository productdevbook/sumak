import { describe, expect, it } from "vitest"

import { paramTypeOf } from "../../src/schema/param-type.ts"

describe("paramTypeOf", () => {
  it.each([
    ["varchar(40)", { kind: "varchar", length: 40 }],
    ["char(3)", { kind: "char", length: 3 }],
    ["timestamp", { kind: "datetime2" }],
    ["bigint", { kind: "bigint" }],
    ["bigserial", { kind: "bigint" }],
    ["numeric(10,2)", { kind: "decimal", precision: 10, scale: 2 }],
    ["numeric(10)", { kind: "decimal", precision: 10, scale: 0 }],
    ["decimal(15, 4)", { kind: "decimal", precision: 15, scale: 4 }],
    ["bytea", { kind: "varbinary" }],
    ["varbinary(max)", { kind: "varbinary" }],
    ["binary(16)", { kind: "varbinary" }],
  ])("%s", (dataType, expected) => {
    expect(paramTypeOf(dataType)).toEqual(expected)
  })

  it.each([
    "varchar",
    "text",
    "varchar(4001)",
    "numeric",
    "numeric(16,2)",
    "timestamptz",
    "integer",
    "uuid",
    "jsonb",
  ])("%s has none", (dataType) => {
    expect(paramTypeOf(dataType)).toBeUndefined()
  })
})
