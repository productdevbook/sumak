import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, relative, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import { CachedEngine, SqlCache } from "./cache.ts"
import { describeSqlFile, sourceOf } from "./describe.ts"
import type { DescribedFile } from "./describe.ts"
import { SQL_FILE_DIALECTS } from "./dialects.ts"
import type { SchemaImport } from "./emit-types.ts"
import { EngineSetupError } from "./engine.ts"
import type { MysqlFlavor, SqlDialectModule, SqlEngine } from "./engine.ts"
import { queryModule } from "./js-module.ts"
import { loadSchema } from "./load-schema.ts"
import type { SchemaInfo } from "./schema-info.ts"
import { loadSqlSchema, schemaJavaScript } from "./sql-schema.ts"

const posix = (path: string): string => path.replaceAll("\\", "/")

export type Env = Readonly<Record<string, string | undefined>>

export interface OptionProblem {
  /** The option it is about. */
  readonly option: string
  readonly message: string
}

/** The schema and the describing database behind one tsconfig entry. */
export class SqlProject {
  readonly #root: string
  readonly #schemaFile: string
  readonly #exportName: string
  readonly #info: SchemaInfo
  readonly #dialect: SqlDialectModule
  readonly #engine: SqlEngine
  /** The module of a schema written in SQL. */
  readonly #schemaCode: string | undefined
  #last: Promise<unknown> = Promise.resolve()

  constructor(parts: {
    readonly root: string
    readonly schemaFile: string
    readonly exportName: string
    readonly info: SchemaInfo
    readonly dialect: SqlDialectModule
    readonly engine: SqlEngine
    readonly schemaCode: string | undefined
  }) {
    this.#root = parts.root
    this.#schemaFile = parts.schemaFile
    this.#exportName = parts.exportName
    this.#info = parts.info
    this.#dialect = parts.dialect
    this.#engine = parts.engine
    this.#schemaCode = parts.schemaCode
  }

  /** One file after another: the database describes in one session. */
  describe(text: string): Promise<DescribedFile> {
    const described = this.#last.then(() =>
      describeSqlFile(text, this.#dialect, this.#engine, this.#info),
    )
    this.#last = described.catch(() => {})
    return described
  }

  /** The schema module when it is written in SQL. */
  get sqlSchemaFile(): string | undefined {
    return this.#schemaCode === undefined ? undefined : this.#schemaFile
  }

  /** The TypeScript of the schema when `fileName` is that file, written in SQL. */
  schemaCode(fileName: string): string | undefined {
    return resolve(fileName) === this.#schemaFile ? this.#schemaCode : undefined
  }

  /** The JavaScript module a SQL file runs as. */
  async javaScript(fileName: string, text: string): Promise<string> {
    const schema = this.schemaCode(fileName)
    if (schema !== undefined) return schemaJavaScript(schema)
    return queryModule(sourceOf(await this.describe(text), this.pathOf(fileName)))
  }

  /** The path of a SQL file from the project root, as query events name it. */
  pathOf(fileName: string): string {
    return posix(relative(this.#root, fileName))
  }

  /** How a module beside `fileName` imports the schema. */
  schemaImport(fileName: string): SchemaImport {
    const path = posix(relative(dirname(fileName), this.#schemaFile))
    // A `.ts` path in an import is an error unless the project allows it; `.js` finds the same file.
    const imported = path.replace(/\.([cm]?)ts$/, ".$1js")
    return {
      path: imported.startsWith("../") ? imported : `./${imported}`,
      name: this.#exportName,
    }
  }

  async close(): Promise<void> {
    await this.#last
    await this.#engine.close()
  }
}

export interface OpenedProject {
  /** `undefined` when a problem keeps the project from checking anything. */
  readonly project: SqlProject | undefined
  readonly problems: readonly OptionProblem[]
  /** Changes whenever the types of a SQL file could. */
  readonly identity: string
  readonly watchedFiles: readonly string[]
  /** The option `schema`, when it names a SQL file. */
  readonly sqlSchemaFile?: string
  /** Where the answers of a server are kept. */
  readonly cacheFile?: string
}

const OPTIONS = ["schema", "dialect", "flavor", "url", "cache"]
const DEFAULT_CACHE = "sumak.sql-cache.json"

function sumakVersion(): string {
  const manifest = fileURLToPath(new URL("../../package.json", import.meta.url).href)
  return (JSON.parse(readFileSync(manifest, "utf8")) as { version: string }).version
}

function identityOf(parts: unknown): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex")
}

function optionProblems(options: Readonly<Record<string, unknown>>): OptionProblem[] {
  const problems: OptionProblem[] = Object.keys(options)
    .filter((option) => !OPTIONS.includes(option))
    .map((option) => ({
      option,
      message: `unknown option ${option}; the options are ${OPTIONS.join(", ")}`,
    }))
  const problem = (option: string, message: string): number => problems.push({ option, message })
  if (typeof options.schema !== "string" || options.schema === "") {
    problems.push({
      option: "schema",
      message: "schema is required: the path of the module that exports your defineSchema() value",
    })
  }
  const { dialect = "pg" } = options
  if (typeof dialect !== "string" || !SQL_FILE_DIALECTS.has(dialect)) {
    problem("dialect", `dialect must be one of ${[...SQL_FILE_DIALECTS.keys()].join(", ")}`)
    return problems
  }
  const { schema, flavor, url, cache } = options
  if (typeof schema === "string" && schema.endsWith(".sql") && dialect !== "pg") {
    problem("schema", "a schema written in SQL is for PostgreSQL; name a module for this dialect")
  }
  if (
    flavor !== undefined &&
    (dialect !== "mysql" || (flavor !== "mysql" && flavor !== "mariadb"))
  ) {
    problem("flavor", 'flavor is "mysql" or "mariadb", for the dialect mysql')
  }
  const server = SQL_FILE_DIALECTS.get(dialect)!.server !== undefined
  if (server && (typeof url !== "string" || !/^[A-Za-z_]\w*$/.test(url))) {
    problem(
      "url",
      `${dialect} needs url: the name of the environment variable with the URL of a server that describes the files`,
    )
  }
  if (!server && url !== undefined) problem("url", `${dialect} is described without a server`)
  if (cache !== undefined && (!server || typeof cache !== "string" || cache === "")) {
    problem("cache", "cache is the path of a file, for the dialects mysql and mssql")
  }
  return problems
}

/** Reads the options of a tsconfig entry, loads its schema and starts the describing database. */
export async function openSqlProject(
  configFile: string,
  options: Readonly<Record<string, unknown>>,
  env: Env = process.env,
): Promise<OpenedProject> {
  const version = sumakVersion()
  const refuse = (problems: OptionProblem[], watchedFiles: readonly string[]): OpenedProject => ({
    project: undefined,
    problems,
    identity: identityOf([version, options, problems]),
    watchedFiles,
  })
  const problems = optionProblems(options)
  if (problems.length > 0) return refuse(problems, [])

  const root = dirname(configFile)
  const schemaFile = resolve(root, options.schema as string)
  const dialect = SQL_FILE_DIALECTS.get((options.dialect as string | undefined) ?? "pg")!
  const flavor = (options.flavor as MysqlFlavor | undefined) ?? "mysql"
  const fromProject = createRequire(resolve(root, "package.json"))
  const load = async (specifier: string): Promise<unknown> =>
    (await import(pathToFileURL(fromProject.resolve(specifier)).href)) as unknown
  const written = schemaFile.endsWith(".sql") ? { sqlSchemaFile: schemaFile } : {}
  let watched: readonly string[] = [schemaFile]
  try {
    const loaded = schemaFile.endsWith(".sql")
      ? await loadSqlSchema(schemaFile, load)
      : await loadSchema({ file: schemaFile, dialect: dialect.name, flavor })
    watched = loaded.files
    if (!loaded.ok) {
      return { ...refuse([{ option: "schema", message: loaded.message }], watched), ...written }
    }
    const { info, name, code } = loaded
    const id = identityOf([version, dialect.name, flavor, info])
    const open = (url?: string): Promise<SqlEngine> =>
      dialect.open({ schema: info, load, flavor, id, ...(url === undefined ? {} : { url }) })
    let engine: SqlEngine
    /** What the types depend on besides the schema. */
    let basis: string
    let kept = {}
    if (dialect.server === undefined) {
      engine = await open()
      basis = engine.version
    } else {
      const variable = options.url as string
      const url = env[variable]
      const file = resolve(root, (options.cache as string | undefined) ?? DEFAULT_CACHE)
      watched = [...watched, file]
      kept = { cacheFile: file }
      const cache = new SqlCache(file)
      const reachable = url !== undefined && url !== ""
      engine = new CachedEngine({
        cache,
        id,
        render: dialect.server.render,
        variable,
        open: reachable ? () => open(url) : undefined,
      })
      // A server knows every statement; without one the types are what the cache holds.
      basis = reachable ? "server" : cache.digest
    }
    return {
      project: new SqlProject({
        root,
        schemaFile,
        exportName: name,
        info,
        dialect,
        engine,
        schemaCode: code,
      }),
      problems: [],
      identity: identityOf([version, options, basis, name, info, code]),
      watchedFiles: watched,
      ...written,
      ...kept,
    }
  } catch (error) {
    if (!(error instanceof EngineSetupError)) throw error
    return { ...refuse([{ option: error.option!, message: error.message }], watched), ...written }
  }
}
