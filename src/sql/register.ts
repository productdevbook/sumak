import * as nodeModule from "node:module"
import { fileURLToPath } from "node:url"

import { InvalidConfigError } from "../errors.ts"
import { compileSqlFile, isSqlSchema, takeCompiled } from "./preload.ts"
import { schemaModuleSync } from "./schema-module.ts"

/** What sumak uses of `Bun.plugin`. */
interface Bun {
  plugin(plugin: {
    name: string
    setup(build: {
      onLoad(
        options: { filter: RegExp },
        load: (args: { path: string }) => Promise<{ contents: string; loader: "js" }>,
      ): unknown
    }): void
  }): unknown
}

type Next = (url: string, context: unknown) => unknown

/** The .sql file of a package is the package's own: it was not written against this schema. */
const OWN = /^(?!.*[\\/]node_modules[\\/]).*\.sql$/
const COMPILED = "?sumak-compiled"
const PRELOAD = new URL(
  import.meta.url.endsWith(".ts") ? "./preload.ts" : "./preload.mjs",
  import.meta.url,
).href

/** Describing takes time and the hook may not wait, so the module it returns does. */
function waitingModule(url: string, path: string): string {
  const compiled = JSON.stringify(url + COMPILED)
  return `import { prepareSqlFile } from ${JSON.stringify(PRELOAD)}
await prepareSqlFile(${JSON.stringify(path)})
export default (await import(${compiled})).default
`
}

function load(url: string, context: unknown, next: Next): unknown {
  const compiled = url.startsWith("file:") && url.endsWith(`.sql${COMPILED}`)
  if (!compiled && !(url.startsWith("file:") && OWN.test(url))) return next(url, context)
  const file = compiled ? url.slice(0, -COMPILED.length) : url
  const path = fileURLToPath(file)
  let source: string
  if (compiled) source = takeCompiled(path)
  else source = isSqlSchema(path) ? schemaModuleSync(path) : waitingModule(file, path)
  return { format: "module", source, shortCircuit: true }
}

const { Bun: bun } = globalThis as { Bun?: Bun }
if (bun !== undefined) {
  bun.plugin({
    name: "sumak",
    setup(build) {
      build.onLoad({ filter: OWN }, async ({ path }) => ({
        contents: await compileSqlFile(path),
        loader: "js",
      }))
    },
  })
} else if (typeof nodeModule.registerHooks === "function") {
  nodeModule.registerHooks({ load } as never)
} else {
  throw new InvalidConfigError("sumak/sql/register needs Node 22.15 or later, Bun or Deno")
}
