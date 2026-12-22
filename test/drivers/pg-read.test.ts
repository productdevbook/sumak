import { describe, expect, it } from "vitest"

import { pgReader } from "../../src/drivers/pg-read.ts"

describe("pgReader", () => {
  it.each<[number, string, unknown]>([
    [16, "t", true],
    [16, "f", false],
    [17, "\\x00ff", new Uint8Array([0, 255])],
    [17, "\\x", new Uint8Array()],
    [17, "a\\000", "a\\000"],
    [20, "9007199254740993", "9007199254740993"],
    [21, "-7", -7],
    [23, "42", 42],
    [25, "42", "42"],
    [114, '{"a":[1]}', { a: [1] }],
    [3802, "null", null],
    [700, "1.5", 1.5],
    [701, "-Infinity", -Infinity],
    [1082, "2024-01-01", "2024-01-01"],
    [1114, "2024-01-01 00:30:00", "2024-01-01 00:30:00"],
    [1184, "2024-01-01 03:30:00.5+03", new Date("2024-01-01T00:30:00.500Z")],
    [1184, "infinity", "infinity"],
    [1184, "0044-03-15 12:00:00+00 BC", "0044-03-15 12:00:00+00 BC"],
    [1186, "1 day 02:00:00", "1 day 02:00:00"],
    [1700, "1.10", "1.10"],
    [16385, "{a}", "{a}"],
  ])("reads oid %i: %s", (oid, text, value) => {
    expect(pgReader(oid)(text)).toEqual(value)
  })

  it.each<[number, string, unknown]>([
    [1000, "{t,NULL,f}", [true, null, false]],
    [1001, '{"\\\\x01"}', [new Uint8Array([1])]],
    [
      1007,
      "{{1,2},{3,NULL}}",
      [
        [1, 2],
        [3, null],
      ],
    ],
    [1009, '{"a,b",NULL,"NULL"}', ["a,b", null, "NULL"]],
    [1016, "{9007199254740993}", ["9007199254740993"]],
    [1115, '{"2024-01-01 00:30:00"}', ["2024-01-01 00:30:00"]],
    [1182, "{2024-01-01}", ["2024-01-01"]],
    [1185, '{"2024-01-01 00:00:00+00",infinity}', [new Date("2024-01-01T00:00:00Z"), "infinity"]],
    [1231, "{1.10}", ["1.10"]],
    [3807, '{"{\\"a\\": 1}"}', [{ a: 1 }]],
  ])("reads an array of oid %i: %s", (oid, text, value) => {
    expect(pgReader(oid)(text)).toEqual(value)
  })
})
