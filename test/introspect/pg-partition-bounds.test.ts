import { describe, expect, it } from "vitest"

import { parsePartitionBound } from "../../src/introspect/pg-partitions.ts"

describe("parsePartitionBound", () => {
  it.each([
    ["DEFAULT", "default"],
    ["FOR VALUES WITH (modulus 4, remainder 3)", { modulus: 4, remainder: 3 }],
    ["FOR VALUES IN ('a, b', 'it''s', NULL)", { in: ["a, b", "it's", null] }],
    [
      "FOR VALUES IN (1, 9007199254740993, 1.50, true)",
      { in: [1, "9007199254740993", "1.50", true] },
    ],
    ["FOR VALUES FROM (MINVALUE) TO ('-5')", { to: "-5" }],
    ["FOR VALUES FROM ('a) TO (b') TO (MAXVALUE)", { from: "a) TO (b" }],
    [
      "FOR VALUES FROM (1, MAXVALUE) TO (2, MAXVALUE)",
      { from: [1, { value: "MAXVALUE" }], to: [2, null] },
    ],
  ])("%s", (text, expected) => {
    expect(parsePartitionBound(text)).toEqual(expected)
  })
})
