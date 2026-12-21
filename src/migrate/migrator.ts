import type { SumakError } from "../errors.ts"
import type { MigrationDb } from "./db.ts"
import { MigrationChecksumError, MigrationHistoryError } from "./file-errors.ts"
import { checkedFileRebuild } from "./file-rebuild.ts"
import { parseFiles, prefixChecksum, SUM_FILE, sumErrors } from "./files.ts"
import type { MigrationFile, ParsedFile } from "./files.ts"
import { createHistory, insertRow, readHistory, updateRow } from "./history.ts"
import type { HistoryRow } from "./history.ts"
import { NO_LIMIT } from "./lock.ts"
import {
  assertRunOptions,
  insideTransaction,
  isCustom,
  MigrationRequiresDriverError,
  MigrationStepError,
  outsideTransaction,
  withMigrationLock,
} from "./runner.ts"
import type { MigrationOptions } from "./runner.ts"
import { NO_TRANSACTION, REBUILD } from "./split-sql.ts"

/** Options of {@link createMigrator}. The lock and the timeouts are those of `applyMigration`. */
export interface MigratorOptions extends Pick<
  MigrationOptions,
  "lock" | "lockTimeoutMs" | "ddlLockTimeoutMs" | "searchPath"
> {
  /**
   * The `.sql` files, in any order. An entry named `sumak.sum` has the files checked against it.
   * `readMigrationFiles()` of `sumak/cli` reads them from a directory; a bundler can inline them.
   */
  readonly files: readonly MigrationFile[]
  /** Apply a file that is older than one the database already has. Default: false. */
  readonly allowUnordered?: boolean
}

/** One migration, as the files and the database have it. */
export interface MigrationStatus {
  /** The 14 digits its file name begins with. */
  readonly id: string
  /**
   * - `applied`: recorded, and the file is the one that was applied.
   * - `pending`: a file the database does not know.
   * - `failed`: stopped at a statement outside a transaction; `up()` continues there.
   * - `modified`: the file was edited after it was applied.
   * - `missing`: recorded, and there is no such file.
   */
  readonly status: "applied" | "pending" | "failed" | "modified" | "missing"
  /** Why `up()` refuses it, or where it stopped. */
  readonly error?: SumakError
}

/** What {@link createMigrator} returns. */
export interface Migrator {
  /** Apply the failed and pending files in id order; returns those this run applied. */
  up(): Promise<MigrationStatus[]>
  /** Every migration of the files and the database, in id order. Writes nothing. */
  status(): Promise<MigrationStatus[]>
  /** {@link status}, and the files are also checked against `sumak.sum`. A bad state does not throw. */
  check(): Promise<MigrationStatus[]>
}

/**
 * Apply migration files from a program, with the lock and the history table of
 * `sumak migrate up`. It uses no file system, so it also runs where there is none.
 *
 * ```ts
 * import { createMigrator } from "sumak/migrate"
 *
 * const migrator = createMigrator(db, {
 *   files: [
 *     { name: "20261218143000_add_tags.sql", sql: "CREATE TABLE tags (id integer PRIMARY KEY)" },
 *   ],
 * })
 * await migrator.up() // [{ id: "20261218143000", status: "applied" }]
 * await migrator.up() // []
 * ```
 *
 * A file and its row in `sumak_migrations` are committed together. On MySQL, and in a file with
 * `-- sumak:transaction none`, each statement is recorded after it ran, and `up()` continues after
 * the last one that did.
 */
export function createMigrator(db: MigrationDb, options: MigratorOptions): Migrator {
  const files = fileMigrator(db, options)
  const plain = (list: readonly NamedStatus[]): MigrationStatus[] =>
    list.map(({ name: _name, ...status }) => status)
  return {
    up: async () => plain(await files.up()),
    status: async () => plain(await files.status()),
    check: async () => plain(await files.check()),
  }
}

export interface NamedStatus extends MigrationStatus {
  readonly name: string
}

interface State extends NamedStatus {
  readonly file?: ParsedFile
}

/** {@link createMigrator} with the name of the file in each entry. */
export function fileMigrator(
  db: MigrationDb,
  options: MigratorOptions,
): {
  up(): Promise<NamedStatus[]>
  status(): Promise<NamedStatus[]>
  check(): Promise<NamedStatus[]>
} {
  const named = (list: readonly State[]): NamedStatus[] =>
    list.map(({ file: _file, ...status }) => status)
  const sum = options.files.find((f) => f.name === SUM_FILE)?.sql

  const states = async (files: readonly ParsedFile[]): Promise<State[]> => {
    if (!db.driverOrNull()) throw new MigrationRequiresDriverError("createMigrator")
    return statesOf(files, await readRows(db, options), options.allowUnordered === true)
  }

  return {
    status: async () => named(await states(await parseFiles(options.files, db.dialectName()))),
    check: async () => {
      const files = await parseFiles(options.files, db.dialectName())
      const errors = sum === undefined ? [] : await sumErrors(files, sum)
      return withSumErrors(named(await states(files)), errors)
    },
    up: async () => {
      const files = await parseFiles(options.files, db.dialectName())
      const [differs] = sum === undefined ? [] : await sumErrors(files, sum)
      if (differs !== undefined) throw differs
      assertRunOptions(db, options)
      const found = await states(files)
      const refused = found.find((s) => s.error !== undefined && s.status !== "failed")
      if (refused !== undefined) throw refused.error!
      const todo = found.flatMap((s) =>
        s.file !== undefined && s.status !== "applied" ? [s.file] : [],
      )
      if (!db.transactionalDdl() || !todo.some(runsWithoutTransaction)) {
        return applyFiles(db, todo, options)
      }
      assertRunOptions(db, { ...options, transaction: false })
      return applyFiles(db, todo, options)
    },
  }
}

const runsWithoutTransaction = (file: ParsedFile): boolean => file.headers.includes(NO_TRANSACTION)

/** What the database has recorded; empty before the first `up`. */
export async function readRows(
  db: MigrationDb,
  scope: Pick<MigratorOptions, "searchPath">,
): Promise<Map<string, HistoryRow>> {
  const { searchPath } = scope
  if (db.dialectName() !== "pg" || searchPath === undefined) return readHistory(db)
  return insideTransaction(db, { searchPath }, { locked: false, rebuilds: false }, readHistory)
}

const unorderedError = (file: ParsedFile, last: HistoryRow): MigrationHistoryError =>
  new MigrationHistoryError(
    `${file.name} is older than ${last.name}, which is already applied; pass --allow-unordered (allowUnordered: true) to apply it`,
  )

const lastApplied = (rows: ReadonlyMap<string, HistoryRow>): HistoryRow | undefined =>
  [...rows.values()].filter((r) => r.complete).at(-1)

const edited = (name: string): MigrationChecksumError =>
  new MigrationChecksumError(name, "was edited after it was applied")

async function statesOf(
  files: readonly ParsedFile[],
  rows: ReadonlyMap<string, HistoryRow>,
  allowUnordered: boolean,
): Promise<State[]> {
  const byId = new Map(files.map((f) => [f.id, f]))
  const last = lastApplied(rows)
  const states: State[] = []
  for (const id of [...new Set([...byId.keys(), ...rows.keys()])].sort()) {
    const file = byId.get(id)
    const row = rows.get(id)
    if (file === undefined) {
      const { name } = row!
      const error = new MigrationHistoryError(`${name} was applied and its file is missing`)
      states.push({ id, name, status: "missing", error })
    } else if (row === undefined) {
      const unordered = last !== undefined && id < last.id && !allowUnordered
      const error = unordered ? unorderedError(file, last) : undefined
      states.push({
        id,
        name: file.name,
        file,
        status: "pending",
        ...(error === undefined ? {} : { error }),
      })
    } else states.push(await recordedState(file, row))
  }
  return states
}

async function recordedState(file: ParsedFile, row: HistoryRow): Promise<State> {
  const { id, name } = file
  const count = row.statementsApplied
  const same = row.complete
    ? row.checksum === file.checksum
    : count <= file.statements.length && row.checksum === (await prefixChecksum(file, count))
  if (!same) return { id, name, file, status: "modified", error: edited(name) }
  if (row.complete) return { id, name, file, status: "applied" }
  const error = new MigrationHistoryError(
    `${name} stopped after ${count} of ${file.statements.length} statements; the next run continues with statement ${count + 1}`,
  )
  return { id, name, file, status: "failed", error }
}

function withSumErrors(
  states: readonly NamedStatus[],
  errors: readonly MigrationChecksumError[],
): NamedStatus[] {
  const out = [...states]
  for (const error of errors) {
    // The dir line is about all files, so the newest one carries it.
    const at =
      error.file === SUM_FILE ? out.length - 1 : out.findIndex((s) => s.name === error.file)
    const found = out[at]
    if (found === undefined) {
      out.push({ id: error.file.slice(0, 14), name: error.file, status: "missing", error })
    } else if (found.error === undefined) out[at] = { ...found, error }
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

async function applyFiles(
  db: MigrationDb,
  files: readonly ParsedFile[],
  options: MigratorOptions,
): Promise<NamedStatus[]> {
  if (files.length === 0) return []
  const { lock, lockTimeoutMs, ddlLockTimeoutMs, searchPath, allowUnordered } = options
  const scope = { lockTimeoutMs, ddlLockTimeoutMs, searchPath, allowUnordered }
  const each = async (on: MigrationDb, locked: boolean): Promise<NamedStatus[]> => {
    const applied: NamedStatus[] = []
    for (const file of files) {
      if (await applyFile(on, file, scope, locked)) {
        applied.push({ id: file.id, name: file.name, status: "applied" })
      }
    }
    return applied
  }
  if (lock === false) return each(db, false)
  // MySQL's lock belongs to the session in any case, and a lock of the caller is taken once.
  if (isCustom(lock) || !db.transactionalDdl()) {
    return withMigrationLock(db, (conn) => each(conn, false), { lock, lockTimeoutMs })
  }
  return each(db, true)
}

/** Returns false when another run has applied the file in the meantime. */
async function applyFile(
  db: MigrationDb,
  file: ParsedFile,
  scope: Pick<
    MigratorOptions,
    "lockTimeoutMs" | "ddlLockTimeoutMs" | "searchPath" | "allowUnordered"
  >,
  locked: boolean,
): Promise<boolean> {
  const { allowUnordered } = scope
  if (!db.transactionalDdl() || runsWithoutTransaction(file)) {
    return outsideTransaction(db, scope, locked, (conn, pause) =>
      runStatements(conn, file, { transactional: false, allowUnordered, pause }),
    )
  }
  const rebuilds = db.dialectName() === "sqlite" && file.headers.includes(REBUILD)
  return insideTransaction(db, scope, { locked, rebuilds }, (tx) =>
    runStatements(tx, file, { transactional: true, allowUnordered, rebuilds }),
  )
}

type Statement = ParsedFile["statements"][number]

async function runStatements(
  conn: MigrationDb,
  file: ParsedFile,
  how: {
    readonly transactional: boolean
    readonly allowUnordered: boolean | undefined
    readonly rebuilds?: boolean
    readonly pause?: ((step: () => Promise<void>) => Promise<void>) | undefined
  },
): Promise<boolean> {
  const { id, name, checksum, statements } = file
  await createHistory(conn)
  const rows = await readHistory(conn)
  const row = rows.get(id)
  const state = row === undefined ? undefined : await recordedState(file, row)
  if (state?.status === "applied") return false
  if (state?.status === "modified") throw state.error!
  // Another run can have applied a newer file while this one waited for the lock.
  const last = lastApplied(rows)
  if (row === undefined && last !== undefined && id < last.id && how.allowUnordered !== true) {
    throw unorderedError(file, last)
  }
  const first = row?.statementsApplied ?? 0
  if (row === undefined)
    await insertRow(conn, { id, name, checksum: await prefixChecksum(file, 0) })

  const started = Date.now()
  const run = async (before?: (statement: Statement) => Promise<void>): Promise<void> => {
    for (const [index, statement] of statements.entries()) {
      if (index < first) continue
      await before?.(statement)
      await runStatement(conn, file, index, how)
      if (how.transactional) continue
      const done = index + 1
      await updateRow(conn, {
        id,
        checksum: await prefixChecksum(file, done),
        statementsApplied: done,
      })
    }
  }
  await (how.rebuilds ? checkedFileRebuild(conn, statements, run) : run())
  await updateRow(conn, {
    id,
    checksum,
    statementsApplied: statements.length,
    durationMs: Date.now() - started,
  })
  return true
}

async function runStatement(
  conn: MigrationDb,
  file: ParsedFile,
  index: number,
  how: {
    readonly transactional: boolean
    readonly pause?: ((step: () => Promise<void>) => Promise<void>) | undefined
  },
): Promise<void> {
  const dialect = conn.dialectName()
  const { sql: written } = file.statements[index]!
  // SQL Server refuses a MERGE without its semicolon.
  const sql = dialect === "mssql" && /\bMERGE\b/i.test(written) ? `${written};` : written
  const run = async (): Promise<void> => {
    try {
      await conn.executeCompiledNoRows({ sql, params: [] }, NO_LIMIT)
    } catch (cause) {
      throw new MigrationStepError({
        index,
        total: file.statements.length,
        sql,
        applied: how.transactional ? [] : file.statements.slice(0, index).map((s) => s.sql),
        transactional: how.transactional,
        dialect,
        cause,
        file: file.name,
      })
    }
  }
  // PostgreSQL cancels a concurrent index build that waits longer than lock_timeout.
  await (how.pause !== undefined && /\bCONCURRENTLY\b/i.test(sql) ? how.pause(run) : run())
}
