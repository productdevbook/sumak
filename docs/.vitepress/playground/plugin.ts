import { readFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { dirname, join, posix, relative, sep } from "node:path"
import { fileURLToPath } from "node:url"

import { build } from "vite"
import type { Plugin } from "vite"

const here = dirname(fileURLToPath(import.meta.url))
const repository = join(here, "../../..")
const ENTRIES = ["index", "pg", "mysql", "sqlite", "mssql"]
const LIBS = ["esnext", "webworker"]
const PREFIX = "virtual:sumak-playground/"

async function readBuilt(file: string): Promise<string> {
  try {
    return await readFile(file, "utf8")
  } catch (cause) {
    throw new Error(
      `The playground uses the build of sumak and ${file} is missing: run "bun run build" in ${repository}.`,
      { cause },
    )
  }
}

/** The declarations sumak's entries and the TypeScript libraries need, by their path in the editor. */
async function library(): Promise<Record<string, string>> {
  const { default: ts } = await import("typescript-in-browser")
  const files: Record<string, string> = {}

  const libs = dirname(createRequire(import.meta.url).resolve("typescript-in-browser"))
  const addLib = async (name: string): Promise<void> => {
    const path = `/lib/lib.${name}.d.ts`
    if (path in files) return
    const text = await readFile(join(libs, posix.basename(path)), "utf8")
    files[path] = text
    for (const { fileName } of ts.preProcessFile(text).libReferenceDirectives)
      await addLib(fileName)
  }
  for (const name of LIBS) await addLib(name)

  const addDeclarations = async (file: string): Promise<void> => {
    const path = `/node_modules/sumak/${relative(repository, file).replaceAll(sep, "/")}`
    if (path in files) return
    const text = await readBuilt(file)
    files[path] = text
    for (const { fileName } of ts.preProcessFile(text).importedFiles)
      if (fileName.startsWith("."))
        await addDeclarations(join(dirname(file), fileName.replace(/\.mjs$/, ".d.mts")))
  }
  for (const entry of ENTRIES) await addDeclarations(join(repository, "dist", `${entry}.d.mts`))

  const manifest = JSON.parse(await readFile(join(repository, "package.json"), "utf8"))
  const { name, type, exports } = manifest as Record<string, unknown>
  files["/node_modules/sumak/package.json"] = JSON.stringify({ name, type, exports })
  return files
}

/** sandbox.worker.ts and the build of sumak as one script without imports. */
async function runtime(): Promise<string> {
  await readBuilt(join(repository, "dist/index.mjs"))
  const result = await build({
    configFile: false,
    envFile: false,
    publicDir: false,
    root: repository,
    logLevel: "warn",
    build: {
      write: false,
      target: "es2022",
      minify: "esbuild",
      lib: { entry: join(here, "sandbox.worker.ts"), formats: ["iife"], name: "playground" },
    },
  })
  const [bundle] = [result].flat()
  const chunk = bundle && "output" in bundle ? bundle.output[0] : undefined
  if (chunk === undefined) throw new Error("The playground runtime was not bundled.")
  return chunk.code
}

/** Gives the playground sumak, its declarations and TypeScript's as modules of the site. */
export function playground(): Plugin {
  const sources: Readonly<Record<string, () => Promise<unknown>>> = { library, runtime }
  const loaded = new Map<string, Promise<unknown>>()
  return {
    name: "sumak-playground",
    resolveId: (id) => (id.startsWith(PREFIX) ? `\0${id}` : undefined),
    async load(id) {
      if (!id.startsWith(`\0${PREFIX}`)) return undefined
      const name = id.slice(PREFIX.length + 1)
      const value = loaded.get(name) ?? sources[name]!()
      loaded.set(name, value)
      return `export default ${JSON.stringify(await value)}`
    },
  }
}
