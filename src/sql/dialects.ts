import type { SqlDialectModule } from "./engine.ts"
import { mssqlSqlFiles } from "./mssql/index.ts"
import { mysqlSqlFiles } from "./mysql/index.ts"
import { pgSqlFiles } from "./pg/index.ts"
import { sqliteSqlFiles } from "./sqlite/index.ts"

/** The dialects a SQL file can be written in, by the `dialect` option of the mapper. */
export const SQL_FILE_DIALECTS: ReadonlyMap<string, SqlDialectModule> = new Map(
  [pgSqlFiles, mysqlSqlFiles, sqliteSqlFiles, mssqlSqlFiles].map((dialect) => [
    dialect.name,
    dialect,
  ]),
)
