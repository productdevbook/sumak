import { readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

import { build as esbuild } from "esbuild"
import { rolldown } from "rolldown"
import { build as vite } from "vite"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { ANSWER, runProject } from "./run-project.ts"
import { ensureDist } from "./sql-project.ts"
import type { SqlProjectFixture } from "./sql-project.ts"

// The describing database of these projects is the installed @electric-sql/pglite.

const TIMEOUT = 120_000
/** The built plugins: the schema of a project imports the built sumak. */
let plugins: typeof import("../../src/sql/plugin.ts")
let fixture: SqlProjectFixture
let broken: SqlProjectFixture

beforeAll(async () => {
  ensureDist()
  plugins = await import(pathToFileURL(resolve("dist/sql/plugin.mjs")).href)
  fixture = runProject()
  broken = runProject({ "src/top-spenders.sql": "SELECT nmae FROM users\n" })
}, 180_000)
afterAll(() => {
  fixture.remove()
  broken.remove()
})

/** Writes the bundle to `out` and names the modules in it and the ones it still imports. */
type Bundle = (project: SqlProjectFixture, out: string) => Promise<string[]>

interface Chunk {
  readonly code: string
  readonly moduleIds: readonly string[]
  readonly imports: readonly string[]
  readonly dynamicImports: readonly string[]
}

const modulesOf = ({ moduleIds, imports, dynamicImports }: Chunk): string[] => [
  ...moduleIds,
  ...imports,
  ...dynamicImports,
]

const BUNDLERS: Record<string, Bundle> = {
  async esbuild({ root }, out) {
    const { metafile } = await esbuild({
      absWorkingDir: root,
      entryPoints: [join(root, "src/main.mjs")],
      outfile: out,
      bundle: true,
      format: "esm",
      platform: "neutral",
      mainFields: ["module"],
      logLevel: "silent",
      metafile: true,
      plugins: [plugins.esbuildSqlFiles({ tsconfig: join(root, "tsconfig.json") })],
    })
    return Object.values(metafile.outputs).flatMap(({ inputs, imports }) => [
      ...Object.keys(inputs),
      ...imports.map(({ path }) => path),
    ])
  },
  async rolldown({ root }, out) {
    const bundle = await rolldown({
      cwd: root,
      input: join(root, "src/main.mjs"),
      logLevel: "silent",
      plugins: [plugins.rolldownSqlFiles({ tsconfig: join(root, "tsconfig.json") })],
    })
    const { output } = await bundle.write({ file: out, format: "esm" })
    await bundle.close()
    return modulesOf(output[0])
  },
  async vite({ root }, out) {
    const built = await vite({
      root,
      configFile: false,
      logLevel: "silent",
      build: {
        write: false,
        minify: false,
        target: "esnext",
        lib: { entry: join(root, "src/main.mjs"), formats: ["es"], fileName: "main" },
      },
      plugins: [plugins.viteSqlFiles({ tsconfig: join(root, "tsconfig.json") })],
    })
    const [{ output }] = [built].flat() as { output: Chunk[] }[]
    writeFileSync(out, output[0]!.code)
    return modulesOf(output[0]!)
  },
}

describe.each(Object.keys(BUNDLERS))("the plugin for %s", (name) => {
  it(
    "puts the compiled statement in the bundle, and nothing that describes one",
    async () => {
      const out = join(fixture.root, `${name}.mjs`)
      const modules = (await BUNDLERS[name]!(fixture, out)).map((id) => id.replaceAll("\\", "/"))
      expect(readFileSync(out, "utf8")).toContain("WHERE u.active = $1")
      expect(modules.filter((id) => /(?:^|\/)dist\/sql\//.test(id))).toEqual([
        expect.stringMatching(/dist\/sql\/file\.mjs$/),
      ])
      expect(modules.filter((id) => /^node:|browser-external|@electric-sql/.test(id))).toEqual([])
      const { status, stdout, stderr } = fixture.run("node", [out])
      expect(stderr).toBe("")
      expect(status).toBe(0)
      expect(JSON.parse(stdout)).toEqual(ANSWER)
    },
    TIMEOUT,
  )

  it(
    "fails the build with the place of a wrong statement",
    async () => {
      const out = join(broken.root, `${name}.mjs`)
      await expect(BUNDLERS[name]!(broken, out)).rejects.toThrow(
        /src\/top-spenders\.sql:1:8: column "nmae" does not exist/,
      )
    },
    TIMEOUT,
  )
})

describe("the plugin for Vite", () => {
  it("leaves a .sql file with a query to Vite", async () => {
    const { load } = plugins.viteSqlFiles()
    const context = { addWatchFile: () => {} }
    expect(await load.call(context, "/src/a.sql?raw")).toBeNull()
    expect(await load.call(context, "/src/a.ts")).toBeNull()
  })

  it("leaves the .sql file of an installed package alone", async () => {
    const { load } = plugins.viteSqlFiles()
    const context = { addWatchFile: () => {} }
    expect(await load.call(context, "/app/node_modules/pkg/a.sql")).toBeNull()
  })

  it(
    "compiles again when the schema has changed",
    async () => {
      const project = runProject()
      try {
        const watched: string[] = []
        const context = { addWatchFile: (file: string) => void watched.push(file) }
        const plugin = plugins.viteSqlFiles({ tsconfig: join(project.root, "tsconfig.json") })
        const file = join(project.root, "src/top-spenders.sql")
        expect((await plugin.load.call(context, file))?.code).toContain("sqlFile(")
        expect(watched).toContain(join(project.root, "src/app-schema.mjs"))
        const schema = project.read("src/app-schema.mjs")
        project.write("src/app-schema.mjs", schema.replace("year:", "years:"))
        await expect(plugin.load.call(context, file)).rejects.toThrow("o.year does not exist")
        project.write("src/app-schema.mjs", schema)
        expect((await plugin.load.call(context, file))?.code).toContain("sqlFile(")
        await plugin.closeBundle()
      } finally {
        project.remove()
      }
    },
    TIMEOUT,
  )
})
