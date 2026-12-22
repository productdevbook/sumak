import type { PGlite } from "@electric-sql/pglite"

import type { AnySchema } from "../../src/schema/define-schema.ts"
import { describeSqlFile, sourceOf } from "../../src/sql/describe.ts"
import type { DescribedFile } from "../../src/sql/describe.ts"
import type { SqlEngine } from "../../src/sql/engine.ts"
import { pgSqlFiles } from "../../src/sql/pg/index.ts"
import { SqlFileProblem } from "../../src/sql/problem.ts"
import { schemaInfo } from "../../src/sql/schema-info.ts"
import type { SqlFileSource } from "../../src/sql/source.ts"

export interface Describer {
  readonly engine: SqlEngine
  describe(text: string): Promise<DescribedFile>
  source(text: string, path?: string): Promise<SqlFileSource>
  /** The problem a file has, and the letters of the file it points at. */
  problem(text: string): Promise<{ message: string; at: string }>
}

/** Creates `schema` in `pg` and describes SQL files on it, as the mapper does. */
export async function describerOn(pg: PGlite, schema: AnySchema): Promise<Describer> {
  class Shared {
    constructor() {
      return pg
    }
  }
  const info = schemaInfo(schema, pgSqlFiles.dialect())
  const engine = await pgSqlFiles.open({ schema: info, load: async () => ({ PGlite: Shared }) })
  const run = (text: string) => describeSqlFile(text, pgSqlFiles, engine, info)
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
  }
}
