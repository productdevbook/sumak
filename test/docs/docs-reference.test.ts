import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

import {
  apiNames,
  columnType,
  dialectMatrix,
  importMap,
  referencePages,
  replaceTable,
  support,
  typeTable,
} from "../../scripts/docs-reference.ts"
import { FEATURES } from "../../src/dialect/features.ts"
import { interval, text, varchar } from "../../src/index.ts"

describe("the generated pages", () => {
  it.each([...referencePages()])("%s is what the code says", (path, content) => {
    expect(readFileSync(path, "utf8")).toBe(content)
  })
})

describe("the dialect matrix", () => {
  it("has one row per feature", () => {
    const rows = dialectMatrix().match(/^\| .* \|$/gm)!
    expect(rows).toHaveLength(Object.keys(FEATURES).length + 2)
    for (const key of Object.keys(FEATURES)) expect(dialectMatrix()).toContain(`| \`${key}\` `)
  })

  it("says yes from the oldest supported version, the version when it is newer, or no", () => {
    const feature = {
      label: "x",
      dialects: ["pg"],
      since: { pg: "15", mysql: "8.0.31", mariadb: "11.4", sqlite: "3.46" },
      hint: "x",
    } as const
    expect(support(feature, "pg")).toBe("yes")
    expect(support(feature, "mysql")).toBe("yes")
    expect(support(feature, "mariadb")).toBe("from 11.4")
    expect(support(feature, "sqlite")).toBe("from 3.46")
    expect(support(feature, "mssql")).toBe("no")
  })
})

describe("the import map", () => {
  it("has a section for every entry of package.json, in its order", () => {
    const { exports } = JSON.parse(readFileSync("package.json", "utf8")) as { exports: object }
    const sections = [...importMap().matchAll(/^## (.*)$/gm)].map((m) => m[1])
    expect(sections).toEqual(Object.keys(exports).map((key) => key.replace(/^\./, "sumak")))
  })

  it("tells values from types and names what is experimental", () => {
    const section = (name: string, facts: string[], code: string) =>
      [`## ${name}`, "", ...facts, "", "````ts", code, "````", ""].join("\n")
    const report = [
      "# x",
      "",
      section(
        "run",
        ["- stability: stable"],
        "/** Says type. */\nexport declare function run(): 1;",
      ),
      section("Row", ["- stability: experimental"], "export interface Row {\n  a: 1\n}"),
      section("Both", ["- stability: stable", "- deprecated"], "class Both {}"),
    ].join("\n")
    expect(apiNames(report)).toEqual([
      { name: "run", type: false, experimental: false },
      { name: "Row", type: true, experimental: true },
      { name: "Both", type: false, experimental: false },
    ])
  })

  it("does not drop a name it cannot read", () => {
    expect(() => apiNames("# x\n\n## a\n\n- stability: stable\n\nno code\n")).toThrow(
      "read 0 of the 1 names of # x",
    )
  })
})

describe("the type table", () => {
  it("prints the type each database gets", () => {
    expect(columnType("mssql", varchar(40))).toBe("`nvarchar(40)`")
    expect(columnType("mysql", text().notNull())).toBe("`text`")
    expect(columnType("sqlite", interval())).toBe("no")
  })

  it("has every column type factory", () => {
    const factories = ["column", "pg-types", "dialect-types"].flatMap((file) =>
      [
        ...readFileSync(`src/schema/${file}.ts`, "utf8").matchAll(
          /^export function (\w+)[^\n]*(?:\n(?!\}|export)[^\n]*)*?(?:NullableColumn|ColumnBuilder)</gm,
        ),
      ].map((m) => m[1]!),
    )
    const shown = new Set(["enumType", "customType"])
    for (const m of typeTable().matchAll(/^\| `(\w+)\(/gm)) shown.add(m[1]!)
    expect(factories.length).toBeGreaterThan(30)
    expect(factories.filter((name) => !shown.has(name))).toEqual([])
  })
})

describe("replaceTable", () => {
  it("replaces what is between the comments and keeps the rest", () => {
    const page = "a\n<!-- t:start -->\nold\n<!-- t:end -->\nb\n"
    expect(replaceTable(page, "t", "new")).toBe("a\n<!-- t:start -->\n\nnew\n\n<!-- t:end -->\nb\n")
  })

  it("throws when a comment is missing", () => {
    expect(() => replaceTable("a", "t", "new")).toThrow("comments are missing")
  })
})
