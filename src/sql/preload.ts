import { SqlFileCompiler } from "./compiler.ts"
import { sqlSchemaOf } from "./tsconfig.ts"

const TSCONFIG = process.env.SUMAK_TSCONFIG || "tsconfig.json"

const compiler = new SqlFileCompiler(TSCONFIG)
const modules = new Map<string, string>()
let schemaFile: { readonly path: string | undefined } | undefined

/** Whether the file is the schema, written in SQL, of the project. */
export function isSqlSchema(path: string): boolean {
  schemaFile ??= { path: sqlSchemaOf(TSCONFIG) }
  return schemaFile.path === path
}

/** The JavaScript of a SQL file. */
export async function compileSqlFile(path: string): Promise<string> {
  return (await compiler.compile(path)).code
}

/** Compiles a file, so that `takeCompiled` can hand its module to a hook that cannot wait. */
export async function prepareSqlFile(path: string): Promise<void> {
  modules.set(path, await compileSqlFile(path))
}

export function takeCompiled(path: string): string {
  return modules.get(path)!
}
