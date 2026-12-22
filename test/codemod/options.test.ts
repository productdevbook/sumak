import { describe, expect, it } from "vitest"

import { notesOf, rewriteFile } from "./rewrite.ts"

const PIPELINE = "#pipeline-and-plugins"

describe("sumak({ rules, optimizeQueries })", () => {
  it("is optimize: { rules }", () => {
    expect(
      rewriteFile(`import { sumak } from "sumak"
const a = sumak({ dialect, schema, rules: [one, two] })
const b = sumak({
  dialect,
  optimizeQueries: true,
  rules,
  schema,
})
`),
    ).toBe(`import { sumak } from "sumak"
const a = sumak({ dialect, schema, optimize: { rules: [one, two] } })
const b = sumak({
  dialect,
  optimize: { rules },
  schema,
})
`)
  })

  it("goes without rules: there are no built-in ones to turn on or off", () => {
    expect(
      rewriteFile(`import { sumak } from "sumak"
const a = sumak({ dialect, schema, optimizeQueries: false })
const b = sumak({
  dialect,
  schema,
  optimizeQueries: true,
})
`),
    ).toBe(`import { sumak } from "sumak"
const a = sumak({ dialect, schema })
const b = sumak({
  dialect,
  schema,
})
`)
  })

  it("keeps an object that names its own rules", () => {
    expect(
      rewriteFile(`import { sumak } from "sumak"
sumak({ dialect, schema, optimizeQueries: { rules: [one], maxIterations: 3 } })
`),
    ).toBe(`import { sumak } from "sumak"
sumak({ dialect, schema, optimize: { rules: [one], maxIterations: 3 } })
`)
  })

  it.each([
    ["rules that never ran", "optimizeQueries: false, rules: [one]"],
    ["a value it cannot read", "optimizeQueries: enabled, rules: [one]"],
    ["built-in rules by name", 'optimizeQueries: { disableRules: ["x"] }'],
  ])("reports %s", (_, options) => {
    const text = `import { sumak } from "sumak"\nsumak({ dialect, schema, ${options} })\n`
    expect(rewriteFile(text)).toBe(text)
    expect(notesOf(text)).toEqual([`2 ${PIPELINE}`])
  })

  it("reads no sumak() that is not the one of sumak", () => {
    const text = `import { sumak } from "./sumak.ts"\nsumak({ rules: [one] })\n`
    expect(rewriteFile(text)).toBe(text)
  })
})

describe("createOtelListener()", () => {
  it("takes the namespace, and the system from the dialect", () => {
    expect(
      rewriteFile(`import { createOtelListener } from "sumak/otel"
createOtelListener({ tracer, dbSystem: "postgresql", dbName: "app" })
createOtelListener({ tracer, dbName })
`),
    ).toBe(`import { createOtelListener } from "sumak/otel"
createOtelListener({ tracer, namespace: "app" })
createOtelListener({ tracer, namespace: dbName })
`)
  })

  it("is reported: the names of the attributes changed", () => {
    expect(
      notesOf(`import { createOtelListener } from "sumak/otel"
createOtelListener({ tracer })
`),
    ).toEqual(["2 #logs-events-and-opentelemetry"])
  })
})
