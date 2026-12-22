import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, relative, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import { describeSqlFile } from "./describe.ts"
import type { DescribedFile } from "./describe.ts"
import { SQL_FILE_DIALECTS } from "./dialects.ts"
import type { SchemaImport } from "./emit-types.ts"
import { EngineSetupError } from "./engine.ts"
import type { SqlDialectModule, SqlEngine } from "./engine.ts"
import { loadSchema } from "./load-schema.ts"
import type { SchemaInfo } from "./schema-info.ts"

const posix = (path: string): string => path.replaceAll("\\", "/")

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

  constructor(parts: {
    readonly root: string
    readonly schemaFile: string
    readonly exportName: string
    readonly info: SchemaInfo
    readonly dialect: SqlDialectModule
    readonly engine: SqlEngine
  }) {
    this.#root = parts.root
    this.#schemaFile = parts.schemaFile
    this.#exportName = parts.exportName
    this.#info = parts.info
    this.#dialect = parts.dialect
    this.#engine = parts.engine
  }

  describe(text: string): Promise<DescribedFile> {
    return describeSqlFile(text, this.#dialect, this.#engine, this.#info)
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

  close(): Promise<void> {
    return this.#engine.close()
  }
}

export interface OpenedProject {
  /** `undefined` when a problem keeps the project from checking anything. */
  readonly project: SqlProject | undefined
  readonly problems: readonly OptionProblem[]
  /** Changes whenever the types of a SQL file could. */
  readonly identity: string
  readonly watchedFiles: readonly string[]
}

const OPTIONS = ["schema", "dialect"]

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
      message: `unknown option ${option}; the options are ${OPTIONS.join(" and ")}`,
    }))
  if (typeof options.schema !== "string" || options.schema === "") {
    problems.push({
      option: "schema",
      message: "schema is required: the path of the module that exports your defineSchema() value",
    })
  }
  const { dialect = "pg" } = options
  if (typeof dialect !== "string" || !SQL_FILE_DIALECTS.has(dialect)) {
    problems.push({
      option: "dialect",
      message: `dialect must be one of ${[...SQL_FILE_DIALECTS.keys()].join(", ")}`,
    })
  }
  return problems
}

/** Reads the options of a tsconfig entry, loads its schema and starts the describing database. */
export async function openSqlProject(
  configFile: string,
  options: Readonly<Record<string, unknown>>,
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
  const loaded = await loadSchema({ file: schemaFile, dialect: dialect.name })
  if (!loaded.ok) return refuse([{ option: "schema", message: loaded.message }], loaded.files)

  const { info, name, files } = loaded
  const fromProject = createRequire(resolve(root, "package.json"))
  try {
    const engine = await dialect.open({
      schema: info,
      load: async (specifier) =>
        (await import(pathToFileURL(fromProject.resolve(specifier)).href)) as unknown,
    })
    return {
      project: new SqlProject({
        root,
        schemaFile,
        exportName: name,
        info,
        dialect,
        engine,
      }),
      problems: [],
      identity: identityOf([version, options, engine.version, name, info]),
      watchedFiles: files,
    }
  } catch (error) {
    if (!(error instanceof EngineSetupError)) throw error
    return refuse([{ option: error.option!, message: error.message }], files)
  }
}
