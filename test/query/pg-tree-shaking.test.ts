import { resolve } from "node:path"

import { build } from "esbuild"
import { describe, expect, it } from "vitest"

async function bundled(imports: string, use: string): Promise<string> {
  const result = await build({
    stdin: {
      contents: `import { defineSchema, integer, sumak, text } from "./src/index.ts"
import { ${imports} } from "./src/pg.ts"
export const db = sumak({
  dialect: pgDialect(),
  schema: defineSchema({ tables: { t: { id: integer(), name: text() } } }),
})
export const used = [${use}]`,
      resolveDir: resolve("."),
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "neutral",
    treeShaking: true,
    write: false,
    logLevel: "error",
  })
  return result.outputFiles[0]!.text
}

const FEATURES = [
  {
    name: "ranges",
    imports: "rangeOverlaps",
    use: "rangeOverlaps",
    present: ["range_overlaps"],
    absent: ["range_adjacent"],
  },
  {
    name: "a range column",
    imports: "tstzrange",
    use: "tstzrange",
    present: ["RangeReader"],
    absent: ["range_overlaps"],
  },
  {
    name: "PostGIS",
    imports: "stDWithin",
    use: "stDWithin",
    present: ["ST_DWithin", "EwkbReader"],
    absent: ["ST_AsGeoJSON"],
  },
  {
    name: "a geography column",
    imports: "geography",
    use: "geography",
    present: ["EwkbReader"],
    absent: ["ST_DWithin"],
  },
  {
    name: "pg_trgm",
    imports: "trigramSimilar",
    use: "trigramSimilar",
    present: ["similarity_op"],
    absent: ["strict_word_similarity"],
  },
]

describe("an app carries only the PostgreSQL features it imports", () => {
  it("none of them comes with pgDialect", async () => {
    const code = await bundled("pgDialect", "")
    expect(code).toContain("PgPrinter")
    for (const { present, absent } of FEATURES) {
      for (const text of [...present, ...absent]) expect(code, text).not.toContain(text)
    }
  })

  it.each(FEATURES)("$name comes with its import, one function at a time", async (feature) => {
    const code = await bundled(`pgDialect, ${feature.imports}`, feature.use)
    for (const text of feature.present) expect(code, text).toContain(text)
    for (const text of feature.absent) expect(code, text).not.toContain(text)
  })
})
