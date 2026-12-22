import type { SqlDialectModule } from "./engine.ts"
import { pgSqlFiles } from "./pg/index.ts"

/** The dialects a SQL file can be written in, by the `dialect` option of the mapper. */
export const SQL_FILE_DIALECTS: ReadonlyMap<string, SqlDialectModule> = new Map([
  [pgSqlFiles.name, pgSqlFiles],
])
