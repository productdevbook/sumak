import { dirname, resolve } from "node:path"

import { SqlFileCompiler } from "./compiler.ts"

/**
 * The option of the bundler plugins.
 *
 * ```ts
 * import type { SqlFilesOptions } from "sumak/sql/plugin"
 *
 * const options: SqlFilesOptions = { tsconfig: "tsconfig.app.json" }
 * ```
 */
export interface SqlFilesOptions {
  /** The config with the `contentMappers` entry for sumak. The default is `tsconfig.json`. */
  readonly tsconfig?: string
}

/**
 * A plugin for Vite and Rolldown, as `viteSqlFiles()` and `rolldownSqlFiles()` return it.
 *
 * ```ts
 * import { rolldownSqlFiles } from "sumak/sql/plugin"
 * import type { SqlFilesRolldownPlugin } from "sumak/sql/plugin"
 *
 * const plugin: SqlFilesRolldownPlugin = rolldownSqlFiles()
 * ```
 */
export interface SqlFilesRolldownPlugin {
  readonly name: string
  readonly enforce: "pre"
  load(
    this: { addWatchFile(file: string): void },
    id: string,
  ): Promise<{ code: string; moduleType: "js"; map: null } | null>
  closeBundle(): Promise<void>
}

/**
 * A plugin for esbuild, as `esbuildSqlFiles()` returns it.
 *
 * ```ts
 * import { esbuildSqlFiles } from "sumak/sql/plugin"
 * import type { SqlFilesEsbuildPlugin } from "sumak/sql/plugin"
 *
 * const plugin: SqlFilesEsbuildPlugin = esbuildSqlFiles()
 * ```
 */
export interface SqlFilesEsbuildPlugin {
  readonly name: string
  setup(build: {
    onLoad(
      options: { filter: RegExp },
      load: (args: { path: string }) => Promise<
        | {
            contents?: string
            loader?: "js"
            resolveDir?: string
            watchFiles?: string[]
            errors?: { text: string }[]
          }
        | undefined
      >,
    ): void
    onDispose(done: () => void): void
  }): void
}

/**
 * A plugin for `Bun.build`, as `bunSqlFiles()` returns it.
 *
 * ```ts
 * import { bunSqlFiles } from "sumak/sql/plugin"
 * import type { SqlFilesBunPlugin } from "sumak/sql/plugin"
 *
 * const plugin: SqlFilesBunPlugin = bunSqlFiles()
 * ```
 */
export interface SqlFilesBunPlugin {
  readonly name: string
  setup(build: {
    onLoad(
      options: { filter: RegExp },
      load: (args: { path: string }) => Promise<{ contents: string; loader: "js" }>,
    ): unknown
  }): void
}

const FILTER = /\.sql$/
const INSTALLED = /[\\/]node_modules[\\/]/
/** The .sql file of a package is the package's own: it was not written against this schema. */
const OWN = /^(?!.*[\\/]node_modules[\\/]).*\.sql$/

const compilerFor = ({ tsconfig = "tsconfig.json" }: SqlFilesOptions): SqlFileCompiler =>
  new SqlFileCompiler(resolve(tsconfig))

/**
 * Compiles `.sql` imports in Vite. The Cloudflare Vite plugin builds a Worker with it.
 *
 * ```ts
 * import { defineConfig } from "vite"
 * import { viteSqlFiles } from "sumak/sql/plugin"
 *
 * export default defineConfig({ plugins: [viteSqlFiles()] })
 * ```
 */
export function viteSqlFiles(options: SqlFilesOptions = {}): SqlFilesRolldownPlugin {
  const compiler = compilerFor(options)
  return {
    name: "sumak:sql",
    enforce: "pre",
    async load(id) {
      // `q.sql?raw` and the like are not the module.
      if (!OWN.test(id)) return null
      const { code, watchedFiles } = await compiler.compile(id)
      for (const file of watchedFiles) this.addWatchFile(file)
      return { code, moduleType: "js", map: null }
    },
    closeBundle: () => compiler.close(),
  }
}

/**
 * Compiles `.sql` imports in Rolldown.
 *
 * ```ts
 * import { rolldown } from "rolldown"
 * import { rolldownSqlFiles } from "sumak/sql/plugin"
 *
 * const bundle = await rolldown({ input: "src/main.ts", plugins: [rolldownSqlFiles()] })
 * ```
 */
export function rolldownSqlFiles(options: SqlFilesOptions = {}): SqlFilesRolldownPlugin {
  return viteSqlFiles(options)
}

/**
 * Compiles `.sql` imports in esbuild.
 *
 * ```ts
 * import { build } from "esbuild"
 * import { esbuildSqlFiles } from "sumak/sql/plugin"
 *
 * await build({ entryPoints: ["src/main.ts"], bundle: true, plugins: [esbuildSqlFiles()] })
 * ```
 */
export function esbuildSqlFiles(options: SqlFilesOptions = {}): SqlFilesEsbuildPlugin {
  const compiler = compilerFor(options)
  return {
    name: "sumak:sql",
    setup(build) {
      build.onLoad({ filter: FILTER }, async ({ path }) => {
        if (INSTALLED.test(path)) return undefined
        try {
          const { code, watchedFiles } = await compiler.compile(path)
          return {
            contents: code,
            loader: "js",
            resolveDir: dirname(path),
            watchFiles: [path, ...watchedFiles],
          }
        } catch (error) {
          return { errors: [{ text: error instanceof Error ? error.message : String(error) }] }
        }
      })
      build.onDispose(() => void compiler.close())
    },
  }
}

/**
 * Compiles `.sql` imports in `Bun.build`.
 *
 * ```js
 * import { bunSqlFiles } from "sumak/sql/plugin"
 *
 * await Bun.build({ entrypoints: ["src/main.ts"], outdir: "dist", plugins: [bunSqlFiles()] })
 * ```
 */
export function bunSqlFiles(options: SqlFilesOptions = {}): SqlFilesBunPlugin {
  const compiler = compilerFor(options)
  return {
    name: "sumak:sql",
    setup(build) {
      build.onLoad({ filter: OWN }, async ({ path }) => ({
        contents: (await compiler.compile(path)).code,
        loader: "js",
      }))
    },
  }
}
