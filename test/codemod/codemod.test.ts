import { describe, expect, it } from "vitest"

import { codemod } from "../../packages/codemod/src/codemod.ts"

const text = `import {
  camelCase,
  sumak,
  queryLimit,
} from "sumak"

sumak({
  optimizeQueries: true,
  schema,
  plugins: [queryLimit({ maxRows: 10 })],
})
`

describe("codemod()", () => {
  it("counts the lines of the new text, or of the original", () => {
    const lineOf = (lines: "current" | "original") =>
      codemod([["a.ts", text]], { lines }).notes.find((n) => n.message.startsWith("queryLimit"))!
        .line
    expect(lineOf("current")).toBe(9)
    expect(lineOf("original")).toBe(10)
  })

  it("goes on past a file that is no code", () => {
    const { changed, failures } = codemod([
      ["bad.ts", "const = "],
      ["good.ts", 'import { text } from "sumak/schema"\n'],
    ])
    expect(failures.map((f) => f.path)).toEqual(["bad.ts"])
    expect([...changed]).toEqual([["good.ts", 'import { text } from "sumak"\n']])
  })

  it("reads every kind of file", () => {
    const sources: [string, string][] = [
      ["a.tsx", 'import { text } from "sumak/schema"\nexport const A = () => <b>{text}</b>\n'],
      ["a.jsx", 'import { text } from "sumak/schema"\nexport const A = () => <b>{text}</b>\n'],
      ["a.cjs", 'const { text } = require("sumak/schema")\nmodule.exports = text\n'],
      ["a.cts", 'import { text } from "sumak/schema"\nexport const a = text\n'],
      ["a.mts", 'import { text } from "sumak/schema"\nexport const a = <T,>(x: T) => x\n'],
      ["a.d.ts", 'import type { ColumnType } from "sumak/schema"\nexport const a: ColumnType<1>\n'],
    ]
    const { changed, failures } = codemod(sources)
    expect(failures).toEqual([])
    expect([...changed]).toEqual(
      sources.map(([path, source]) => [path, source.replace("sumak/schema", "sumak")]),
    )
  })

  it("keeps CRLF and comments", () => {
    const source = '// first\r\nimport { a } from "sumak/schema" // last\r\n'
    expect(codemod([["a.ts", source]]).changed.get("a.ts")).toBe(
      '// first\r\nimport { a } from "sumak" // last\r\n',
    )
  })
})
