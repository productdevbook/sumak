import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

import {
  QUERY_COUNT,
  TABLE_COUNTS,
  queriesSource,
  schemaSource,
} from "../../bench/types/generate.ts"
import { firstLoad, overBudget } from "../../scripts/budget.ts"

describe("overBudget", () => {
  it("allows growth up to the tolerance and any reduction", () => {
    expect(overBudget({ a: 115, b: 10 }, { a: 100, b: 100 }, 0.15)).toEqual([])
  })

  it("names what grew more", () => {
    expect(overBudget({ a: 116, b: 100 }, { a: 100, b: 100 }, 0.15)).toEqual([
      "a: 116 is 16.0 % above 100",
    ])
  })

  it("fails when a measurement and the baseline do not name the same things", () => {
    expect(overBudget({ a: 1 }, { b: 1 }, 0.15)).toEqual([
      "b: in the baseline but not measured",
      "a: measured but not in the baseline",
    ])
  })
})

describe("firstLoad", () => {
  it("follows import statements from the entry and leaves out what import() loads", () => {
    const outputs = {
      "app.js": {
        entryPoint: "app.mjs",
        imports: [
          { path: "shared.js", kind: "import-statement" },
          { path: "lazy.js", kind: "dynamic-import" },
          { path: "node:fs", kind: "import-statement" },
        ],
      },
      "shared.js": { imports: [] },
      "lazy.js": {
        entryPoint: "lazy.mjs",
        imports: [{ path: "only-lazy.js", kind: "import-statement" }],
      },
      "only-lazy.js": { imports: [] },
    }
    expect(firstLoad(outputs).sort()).toEqual(["app.js", "shared.js"])
  })
})

describe("the type-check fixtures", () => {
  it.each(TABLE_COUNTS)("%i tables, with 50 queries that name only those tables", (tables) => {
    const schema = schemaSource(tables)
    expect(schema.match(/table\d+: \{$/gm)).toHaveLength(tables)
    expect(schema.match(/table\d+: \{ parent: r\.one\(/g)).toHaveLength(tables)
    const queries = queriesSource(tables)
    expect(queries.match(/export const q\d+/g)).toHaveLength(QUERY_COUNT)
    const named = [...queries.matchAll(/\btable(\d+)\b/g)].map((match) => Number(match[1]))
    expect(Math.max(...named)).toBeLessThan(tables)
  })

  it.each([
    "leftJoin(",
    ".insertInto(",
    ".update(",
    ".groupBy(",
    "parent: {",
    '.with("recent"',
    ".cursor(",
    ".mergeInto(",
  ])("%s is in more than one query", (text) => {
    expect(queriesSource(10).split(text).length).toBeGreaterThan(2)
  })

  it("the baseline has both numbers for each", () => {
    const { fixtures } = JSON.parse(readFileSync("bench/types/baseline.json", "utf8")) as {
      fixtures: Record<string, { instantiations: number; checkTimeSeconds: number }>
    }
    expect(Object.keys(fixtures).map(Number)).toEqual([...TABLE_COUNTS])
    for (const { instantiations, checkTimeSeconds } of Object.values(fixtures)) {
      expect(instantiations).toBeGreaterThan(1000)
      expect(checkTimeSeconds).toBeGreaterThan(0)
    }
  })
})

describe("bench/size.json", () => {
  it("has the whole bundle and its first chunk for each dialect, and an app that only builds SQL", () => {
    const sizes = JSON.parse(readFileSync("bench/size.json", "utf8")) as Record<string, number>
    expect(Object.keys(sizes)).toEqual([
      ...["pg", "mysql", "sqlite", "mssql"].flatMap((name) => [name, `${name} first chunk`]),
      "pg sql only",
    ])
  })
})
