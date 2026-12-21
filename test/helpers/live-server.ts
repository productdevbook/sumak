import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"

const env =
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {}

/** The version each CI cell names; a suite then builds its dialect for that server. */
export const liveVersions = {
  pg: env.LIVE_PG_VERSION,
  mysql: env.LIVE_MYSQL_VERSION,
  mariadb: env.LIVE_MARIADB_VERSION,
  mssql: env.LIVE_MSSQL_VERSION,
  sqlite: env.LIVE_SQLITE_VERSION,
} as const

export const livePorts = {
  pg: Number(env.LIVE_PG_PORT ?? 5433),
  mysql: Number(env.LIVE_MYSQL_PORT ?? 3307),
  mariadb: Number(env.LIVE_MARIADB_PORT ?? 3308),
  mssql: Number(env.LIVE_MSSQL_PORT ?? 1434),
} as const

const given = (version: string | undefined) => (version === undefined ? {} : { version })

export const livePgDialect = () => pgDialect(given(liveVersions.pg))
export const liveMysqlDialect = () => mysqlDialect(given(liveVersions.mysql))
export const liveMariadbDialect = () =>
  mysqlDialect({ flavor: "mariadb", ...given(liveVersions.mariadb) })
export const liveMssqlDialect = () => mssqlDialect(given(liveVersions.mssql))
export const liveSqliteDialect = () => sqliteDialect(given(liveVersions.sqlite))
