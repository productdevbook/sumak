import type { AnySchema } from "../../src/schema/define-schema.ts"
import { describeSqlFile, sourceOf } from "../../src/sql/describe.ts"
import type { DescribedFile } from "../../src/sql/describe.ts"
import type { EngineOptions, SqlDialectModule, SqlEngine } from "../../src/sql/engine.ts"
import { SqlFileProblem } from "../../src/sql/problem.ts"
import { schemaInfo } from "../../src/sql/schema-info.ts"
import type { SqlFileSource } from "../../src/sql/source.ts"

export interface Describer {
  readonly engine: SqlEngine
  describe(text: string): Promise<DescribedFile>
  source(text: string, path?: string): Promise<SqlFileSource>
  /** The problem a file has, and the letters of the file it points at. */
  problem(text: string): Promise<{ message: string; at: string }>
  /** Each result column that is never null as `name`, each other one as `name?`. */
  columns(text: string): Promise<string[]>
}

/** Creates `schema` on an engine and describes SQL files on it, as the mapper does. */
export async function describerFor(
  dialect: SqlDialectModule,
  schema: AnySchema,
  options: Partial<EngineOptions> = {},
): Promise<Describer> {
  const flavor = options.flavor ?? "mysql"
  const info = schemaInfo(schema, dialect.dialect(flavor))
  const engine = await dialect.open({
    schema: info,
    flavor,
    id: "0".repeat(64),
    load: (name) => import(name),
    ...options,
  })
  const run = (text: string) => describeSqlFile(text, dialect, engine, info)
  return {
    engine,
    describe: run,
    source: async (text, path = "src/query.sql") => sourceOf(await run(text), path),
    async problem(text) {
      try {
        await run(text)
      } catch (error) {
        if (!(error instanceof SqlFileProblem)) throw error
        return { message: error.message, at: text.slice(error.span.start, error.span.end) }
      }
      throw new Error("the file was described without a problem")
    },
    columns: async (text) =>
      (await run(text)).columns.map(({ name, nullable }) => (nullable ? `${name}?` : name)),
  }
}
