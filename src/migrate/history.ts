import { runQuery } from "../driver/execute.ts"
import type { Row } from "../driver/types.ts"
import type { SQLDialect } from "../types.ts"
import { quoteIdentifier } from "../utils/identifier.ts"
import { formatParam } from "../utils/param.ts"
import type { MigrationDb } from "./db.ts"
import { HISTORY_TABLE } from "./history-table.ts"
import { NO_LIMIT } from "./lock.ts"

/** A file the database knows. */
export interface HistoryRow {
  readonly id: string
  readonly name: string
  /** Of the whole file, or while it is not `complete` of the text before the next statement. */
  readonly checksum: string
  readonly statementsApplied: number
  readonly complete: boolean
}

const SPEC: Record<
  SQLDialect,
  {
    readonly exists: string
    readonly columns: string
    readonly now: string
    /** Every table a user has made, whatever the namespace. */
    readonly tables: string
  }
> = {
  pg: {
    exists: `SELECT count(*) AS n FROM pg_tables WHERE schemaname = current_schema() AND tablename = '${HISTORY_TABLE}'`,
    columns:
      "id varchar(14) PRIMARY KEY, name varchar(255) NOT NULL, checksum varchar(80) NOT NULL, statements_applied integer NOT NULL, applied_at timestamptz, duration_ms integer",
    now: "now()",
    tables:
      "SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r', 'p') AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_' AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e') ORDER BY c.relname",
  },
  mysql: {
    exists: `SELECT count(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = '${HISTORY_TABLE}'`,
    columns:
      "id varchar(14) PRIMARY KEY, name varchar(255) NOT NULL, checksum varchar(80) NOT NULL, statements_applied int NOT NULL, applied_at datetime(6), duration_ms int",
    now: "UTC_TIMESTAMP(6)",
    tables:
      "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' ORDER BY table_name",
  },
  sqlite: {
    exists: `SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = '${HISTORY_TABLE}'`,
    columns:
      "id text PRIMARY KEY, name text NOT NULL, checksum text NOT NULL, statements_applied integer NOT NULL, applied_at text, duration_ms integer",
    now: "strftime('%Y-%m-%dT%H:%M:%fZ','now')",
    tables:
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name",
  },
  mssql: {
    exists: `SELECT count(*) AS n FROM sys.tables WHERE schema_id = SCHEMA_ID() AND name = '${HISTORY_TABLE}'`,
    columns:
      "id varchar(14) NOT NULL PRIMARY KEY, name nvarchar(255) NOT NULL, checksum varchar(80) NOT NULL, statements_applied int NOT NULL, applied_at datetime2(3), duration_ms int",
    now: "SYSUTCDATETIME()",
    tables: "SELECT name FROM sys.tables WHERE is_ms_shipped = 0 ORDER BY name",
  },
}

const tableOf = (conn: MigrationDb): string => quoteIdentifier(HISTORY_TABLE, conn.dialectName())

const read = (conn: MigrationDb, sql: string): Promise<Row[]> =>
  runQuery(conn.driverOrNull()!, { sql, params: [] }, (r) => r, NO_LIMIT, conn.runContext?.())

async function write(conn: MigrationDb, sql: string, params: readonly unknown[]): Promise<void> {
  await conn.executeCompiledNoRows({ sql, params: [...params] }, NO_LIMIT)
}

export async function hasHistory(conn: MigrationDb): Promise<boolean> {
  const [row] = await read(conn, SPEC[conn.dialectName()].exists)
  return Number(row?.n) > 0
}

/** The tables of the database, `sumak_migrations` among them. */
export async function userTables(conn: MigrationDb): Promise<string[]> {
  return (await read(conn, SPEC[conn.dialectName()].tables)).map((r) => String(r.name))
}

/** The files the database knows by id; empty without the table. */
export async function readHistory(conn: MigrationDb): Promise<Map<string, HistoryRow>> {
  if (!(await hasHistory(conn))) return new Map()
  const rows = await read(
    conn,
    `SELECT id, name, checksum, statements_applied, CASE WHEN applied_at IS NULL THEN 0 ELSE 1 END AS complete FROM ${tableOf(conn)} ORDER BY id`,
  )
  return new Map(
    rows.map((r) => [
      String(r.id),
      {
        id: String(r.id),
        name: String(r.name),
        checksum: String(r.checksum),
        statementsApplied: Number(r.statements_applied),
        complete: Number(r.complete) === 1,
      },
    ]),
  )
}

/** Create the table in the connection's current schema unless it is there. */
export async function createHistory(conn: MigrationDb): Promise<void> {
  if (await hasHistory(conn)) return
  await write(conn, `CREATE TABLE ${tableOf(conn)} (${SPEC[conn.dialectName()].columns})`, [])
}

export async function deleteRow(conn: MigrationDb, id: string): Promise<void> {
  const value = formatParam(0, conn.dialectName())
  await write(conn, `DELETE FROM ${tableOf(conn)} WHERE id = ${value}`, [id])
}

export async function insertRow(
  conn: MigrationDb,
  row: Pick<HistoryRow, "id" | "name" | "checksum">,
): Promise<void> {
  const values = [0, 1, 2, 3].map((i) => formatParam(i, conn.dialectName())).join(", ")
  await write(
    conn,
    `INSERT INTO ${tableOf(conn)} (id, name, checksum, statements_applied) VALUES (${values})`,
    [row.id, row.name, row.checksum, 0],
  )
}

/** Record how far a file is; with `durationMs` it is complete, and `name` gives it another one. */
export async function updateRow(
  conn: MigrationDb,
  row: Pick<HistoryRow, "id" | "checksum" | "statementsApplied"> & {
    readonly name?: string
    readonly durationMs?: number
  },
): Promise<void> {
  const dialect = conn.dialectName()
  const params: unknown[] = []
  const bind = (value: unknown): string => formatParam(params.push(value) - 1, dialect)
  const set = [
    ...(row.name === undefined ? [] : [`name = ${bind(row.name)}`]),
    `checksum = ${bind(row.checksum)}`,
    `statements_applied = ${bind(row.statementsApplied)}`,
    ...(row.durationMs === undefined
      ? []
      : [`applied_at = ${SPEC[dialect].now}`, `duration_ms = ${bind(row.durationMs)}`]),
  ].join(", ")
  await write(conn, `UPDATE ${tableOf(conn)} SET ${set} WHERE id = ${bind(row.id)}`, params)
}
