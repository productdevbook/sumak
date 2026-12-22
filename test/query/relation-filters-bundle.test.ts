import { resolve } from "node:path"

import { build } from "esbuild"
import { expect, it } from "vitest"

async function modulesOf(names: string): Promise<string[]> {
  const { metafile } = await build({
    stdin: {
      contents: `import { ${names} } from "./src/index.ts"\nconsole.log(${names})`,
      resolveDir: resolve("."),
    },
    bundle: true,
    format: "esm",
    platform: "neutral",
    write: false,
    metafile: true,
    logLevel: "silent",
  })
  return Object.values(metafile.outputs).flatMap(({ inputs }) =>
    Object.entries(inputs).flatMap(([path, { bytesInOutput }]) =>
      bytesInOutput > 0 ? [path] : [],
    ),
  )
}

it("a bundle has the relation filters only when it uses them", async () => {
  const file = "src/query/relation-filters.ts"
  expect(await modulesOf("sumak, defineSchema")).not.toContain(file)
  expect(await modulesOf("sumak, defineSchema, relations")).toContain(file)
})
