import type { SumakError } from "../errors.ts"
import type { MigrationDb } from "./db.ts"
import { MigrationChecksumError, MigrationHistoryError } from "./file-errors.ts"
import { checkedFileRebuild } from "./file-rebuild.ts"
import {
  baselineName,
  parseFiles,
  prefixChecksum,
  replacedIds,
  SUM_FILE,
  sumErrors,
} from "./files.ts"
import type { MigrationFile, ParsedFile } from "./files.ts"
import { createHistory, deleteRow, insertRow, readHistory, updateRow } from "./history.ts"
import type { HistoryRow } from "./history.ts"
import { NO_LIMIT } from "./lock.ts"
import { assertForeignKeys, readFlag } from "./run-rebuild.ts"
import {
  assertRunOptions,
  insideTransaction,
  invalidIndexesAfter,
  isCustom,
  MigrationRequiresDriverError,
  MigrationStepError,
  outsideTransaction,
  pinned,
  withMigrationLock,
} from "./runner.ts"
import type { MigrationOptions } from "./runner.ts"
import { endsTransaction, NO_TRANSACTION, REBUILD } from "./split-sql.ts"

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
   *
   * A file `sumak migrate squash` wrote is `applied` when the files it replaces are; the next
   * `up()` puts it in their place in the history.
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
  /** The database has all the files this one replaces, and its history still lists them. */
  readonly converges?: true
}

/** What a rehearsal ran, by file name. */
export interface Rehearsal {
  readonly rehearsed: readonly string[]
  /** From the first file that cannot run in the transaction of the rehearsal. */
  readonly notRehearsed: readonly string[]
  readonly failure?: { readonly file: string; readonly error: unknown }
}

export interface PendingStatement {
  /** The name of its file. */
  readonly file: string
  readonly sql: string
  readonly destructive: boolean
}

export type FileCheck = (tx: MigrationDb, file: ParsedFile) => Promise<void>

/** Ends the transaction of a rehearsal that found nothing wrong. */
class RolledBack extends Error {}

/** {@link createMigrator} with the name of the file in each entry. */
export function fileMigrator(
  db: MigrationDb,
  options: MigratorOptions,
): {
  up(): Promise<NamedStatus[]>
  status(): Promise<NamedStatus[]>
  check(): Promise<NamedStatus[]>
  /**
   * Run the pending files in one transaction and roll it back. `check` runs in it before each file,
   * and before the first one that is not rehearsed; what it throws is the failure of that file.
   */
  rehearse(check?: FileCheck): Promise<Rehearsal>
  /** The statements `up` would run, in order; throws when `up` must refuse. */
  pending(): Promise<PendingStatement[]>
  /** Record `file` as the first one applied, without running it; false when it is recorded. */
  record(file: ParsedFile): Promise<boolean>
} {
  const named = (list: readonly State[]): NamedStatus[] =>
    list.map(({ file: _file, converges: _converges, ...status }) => status)
  const sum = options.files.find((f) => f.name === SUM_FILE)?.sql

  const states = async (files: readonly ParsedFile[]): Promise<State[]> => {
    if (!db.driverOrNull()) throw new MigrationRequiresDriverError("createMigrator")
    return statesOf(files, await readRows(db, options), options.allowUnordered === true)
  }

  /** What `up` has to do; throws when it must refuse. */
  const unapplied = async (): Promise<(State & { readonly file: ParsedFile })[]> => {
    const files = await parseFiles(options.files, db.dialectName())
    const [differs] = sum === undefined ? [] : await sumErrors(files, sum)
    if (differs !== undefined) throw differs
    assertRunOptions(db, options)
    const found = await states(files)
    const refused = found.find((s) => s.error !== undefined && s.status !== "failed")
    if (refused !== undefined) throw refused.error!
    return found.flatMap((s) =>
      s.file !== undefined && (s.status !== "applied" || s.converges)
        ? [{ ...s, file: s.file }]
        : [],
    )
  }

  return {
    status: async () => named(await states(await parseFiles(options.files, db.dialectName()))),
    check: async () => {
      const files = await parseFiles(options.files, db.dialectName())
      const errors = sum === undefined ? [] : await sumErrors(files, sum)
      return withSumErrors(named(await states(files)), errors)
    },
    rehearse: async (check) => {
      const todo = await unapplied()
      return rehearseFiles(
        db,
        todo.filter((s) => s.converges !== true).map((s) => s.file),
        options,
        check,
      )
    },
    pending: async () => {
      const todo = await unapplied()
      const rows = await readRows(db, options)
      return todo.flatMap(({ file, converges }) =>
        converges
          ? []
          : file.statements
              .slice(rows.get(file.id)?.statementsApplied ?? 0)
              .map(({ sql, destructive }) => ({ file: file.name, sql, destructive })),
      )
    },
    record: async (file) => {
      assertRunOptions(db, options)
      return withFileLock(db, options, (on, scope, locked) => {
        const run = (conn: MigrationDb): Promise<boolean> => recordFile(conn, file)
        return db.transactionalDdl()
          ? insideTransaction(on, scope, { locked, rebuilds: false }, run)
          : outsideTransaction(on, scope, locked, run)
      })
    },
    up: async () => {
      const todo = (await unapplied()).map((s) => s.file)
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
  const replaced = new Set(files.flatMap(replacedIds))
  const states: State[] = []
  for (const id of [...new Set([...byId.keys(), ...rows.keys()])].sort()) {
    const file = byId.get(id)
    if (file !== undefined) states.push(await stateOf(file, rows, allowUnordered))
    else if (!replaced.has(id)) {
      const { name } = rows.get(id)!
      const error = new MigrationHistoryError(`${name} was applied and its file is missing`)
      states.push({ id, name, status: "missing", error })
    }
  }
  return states
}

async function stateOf(
  file: ParsedFile,
  rows: ReadonlyMap<string, HistoryRow>,
  allowUnordered: boolean,
): Promise<State> {
  const { id, name } = file
  const row = rows.get(id)
  const replaced = replacedIds(file)
  const old =
    replaced.some((r) => r !== id && rows.has(r)) ||
    (replaced.length > 0 && row !== undefined && row.name !== name)
  if (old) {
    // MySQL can stop between the statements that put the new row in place of the old ones.
    const moved = row?.complete === true && row.checksum === file.checksum
    if (moved || hasReplaced(id, replaced, rows)) {
      return { id, name, file, status: "applied", converges: true }
    }
    const error = new MigrationHistoryError(
      `the database has only part of the migrations ${name} replaces; deploy the files from before the squash first`,
    )
    return { id, name, file, status: "pending", error }
  }
  if (row !== undefined) return recordedState(file, row)
  const last = lastApplied(rows)
  const unordered = last !== undefined && id < last.id && !allowUnordered
  const error = unordered ? unorderedError(file, last) : undefined
  return { id, name, file, status: "pending", ...(error === undefined ? {} : { error }) }
}

/** An earlier squash has taken the rows below its own away. */
function hasReplaced(
  id: string,
  replaced: readonly string[],
  rows: ReadonlyMap<string, HistoryRow>,
): boolean {
  const complete = (r: string): boolean => rows.get(r)?.complete === true
  const squashed = replaced.filter(
    (r) => r !== id && complete(r) && rows.get(r)!.name === baselineName(r),
  )
  return replaced.every((r) => complete(r) || (!rows.has(r) && squashed.some((s) => r < s)))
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
  return withFileLock(db, options, async (on, scope, locked) => {
    const applied: NamedStatus[] = []
    for (const file of files) {
      if (await applyFile(on, file, scope, locked)) {
        applied.push({ id: file.id, name: file.name, status: "applied" })
      }
    }
    return applied
  })
}

type FileScope = Pick<
  MigratorOptions,
  "lockTimeoutMs" | "ddlLockTimeoutMs" | "searchPath" | "allowUnordered"
>

/** Run `fn` under the lock the options ask for; `locked` leaves taking it to each file. */
async function withFileLock<T>(
  db: MigrationDb,
  options: MigratorOptions,
  fn: (on: MigrationDb, scope: FileScope, locked: boolean) => Promise<T>,
): Promise<T> {
  const { lock, lockTimeoutMs, ddlLockTimeoutMs, searchPath, allowUnordered } = options
  const scope = { lockTimeoutMs, ddlLockTimeoutMs, searchPath, allowUnordered }
  if (lock === false) return fn(db, scope, false)
  // MySQL's lock belongs to the session in any case, and a lock of the caller is taken once.
  if (isCustom(lock) || !db.transactionalDdl()) {
    return withMigrationLock(db, (conn) => fn(conn, scope, false), { lock, lockTimeoutMs })
  }
  return fn(db, scope, true)
}

async function rehearseFiles(
  db: MigrationDb,
  files: readonly ParsedFile[],
  options: MigratorOptions,
  check?: FileCheck,
): Promise<Rehearsal> {
  const names = files.map((f) => f.name)
  const dialect = db.dialectName()
  const stop = files.findIndex(
    (f) => runsWithoutTransaction(f) || f.statements.some((s) => endsTransaction(s.sql, dialect)),
  )
  const run = stop === -1 ? files : files.slice(0, stop)
  const next = files[run.length]
  if (run.length === 0 && (next === undefined || check === undefined)) {
    return { rehearsed: [], notRehearsed: names }
  }
  const rebuilds = dialect === "sqlite" && run.some((f) => f.headers.includes(REBUILD))
  let at = -1
  try {
    await withFileLock(db, options, (on, scope, locked) =>
      pinnedFlag(on, rebuilds, (conn, enforced) =>
        insideTransaction(conn, scope, { locked, rebuilds }, async (tx) => {
          const rows = await readHistory(tx)
          for (const [i, file] of run.entries()) {
            at = i
            if (rows.get(file.id)?.complete === true) continue
            await check?.(tx, file)
            await rehearseFile(tx, file, enforced)
          }
          if (next !== undefined) {
            at = run.length
            await check?.(tx, next)
          }
          throw new RolledBack()
        }),
      ),
    )
  } catch (error) {
    if (at === -1) throw error
    if (!(error instanceof RolledBack)) {
      const done = { rehearsed: names.slice(0, at), notRehearsed: names.slice(at) }
      if (waitsForCommit(error, files, at)) return done
      return { ...done, failure: { file: names[at]!, error } }
    }
  }
  return { rehearsed: run.map((f) => f.name), notRehearsed: names.slice(run.length) }
}

/** Whether foreign keys are enforced on the connection, read before a rebuild turns them off. */
async function pinnedFlag<T>(
  db: MigrationDb,
  rebuilds: boolean,
  fn: (conn: MigrationDb, enforced: boolean) => Promise<T>,
): Promise<T> {
  if (!rebuilds) return fn(db, false)
  return pinned(db, async (conn) => fn(conn, await readFlag(conn.driverOrNull()!, "foreign_keys")))
}

async function rehearseFile(tx: MigrationDb, file: ParsedFile, enforced: boolean): Promise<void> {
  const run = async (before?: (statement: Statement) => Promise<void>): Promise<void> => {
    for (const [index, statement] of file.statements.entries()) {
      await before?.(statement)
      await runStatement(tx, file, index, { transactional: true })
    }
  }
  if (tx.dialectName() === "sqlite" && file.headers.includes(REBUILD)) {
    await checkedFileRebuild(tx, file, run)
    return
  }
  await run()
  if (enforced) await assertForeignKeys(tx.driverOrNull()!)
  if (tx.dialectName() === "pg") await checkDeferred(tx)
}

/**
 * `up` commits after each file, which is when PostgreSQL checks the deferred constraints. They are
 * named, because `ALL` would also change the ones the next files create. A name is all of its
 * schema's constraints, and the server refuses to defer it when one of them is not deferrable.
 */
async function checkDeferred(tx: MigrationDb): Promise<void> {
  const [row] = await tx
    .driverOrNull()!
    .query(
      "SELECT string_agg(DISTINCT quote_ident(n.nspname) || '.' || quote_ident(c.conname), ', ') AS names FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE c.condeferred AND has_schema_privilege(n.oid, 'USAGE') AND NOT EXISTS (SELECT 1 FROM pg_constraint o WHERE o.connamespace = c.connamespace AND o.conname = c.conname AND NOT o.condeferrable)",
      [],
    )
  if (typeof row?.names !== "string") return
  for (const mode of ["IMMEDIATE", "DEFERRED"]) {
    await tx.executeCompiledNoRows(
      { sql: `SET CONSTRAINTS ${row.names} ${mode}`, params: [] },
      NO_LIMIT,
    )
  }
}

const ADD_VALUE = /\bADD\s+VALUE\b/i

/** PostgreSQL lets no statement use an enum value before the file that added it is committed. */
function waitsForCommit(error: unknown, files: readonly ParsedFile[], at: number): boolean {
  if (ADD_VALUE.test(files[at]!.text)) return false
  if (!files.slice(0, at).some((f) => ADD_VALUE.test(f.text))) return false
  for (let e = error; e instanceof Error; e = e.cause) {
    if ((e as { code?: unknown }).code === "55P04") return true
  }
  return false
}

async function recordFile(conn: MigrationDb, file: ParsedFile): Promise<boolean> {
  const { id, name, checksum } = file
  await createHistory(conn)
  const rows = await readHistory(conn)
  if (rows.size > 0) {
    const state = await stateOf(file, rows, false)
    if (state.status === "applied" && !state.converges) return false
    throw (
      state.error ??
      new MigrationHistoryError(
        `this database has applied other migrations; sumak migrate up puts ${name} in their place`,
      )
    )
  }
  await insertRow(conn, { id, name, checksum })
  await updateRow(conn, {
    id,
    checksum,
    statementsApplied: file.statements.length,
    durationMs: 0,
  })
  return true
}

/** Returns false when another run has applied the file in the meantime. */
async function applyFile(
  db: MigrationDb,
  file: ParsedFile,
  scope: FileScope,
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
  // Another run can have changed the history while this one waited for the lock.
  const state = await stateOf(file, rows, how.allowUnordered === true)
  if (state.converges) {
    await convergeHistory(conn, file, rows)
    return false
  }
  if (state.status === "applied") return false
  if (state.status !== "failed" && state.error !== undefined) throw state.error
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
  await (how.rebuilds ? checkedFileRebuild(conn, file, run) : run())
  await updateRow(conn, {
    id,
    checksum,
    statementsApplied: statements.length,
    durationMs: Date.now() - started,
  })
  return true
}

/** The file takes the place of those it replaces; the last of them has its id. */
async function convergeHistory(
  conn: MigrationDb,
  file: ParsedFile,
  rows: ReadonlyMap<string, HistoryRow>,
): Promise<void> {
  const { id, name, checksum, statements } = file
  await updateRow(conn, { id, name, checksum, statementsApplied: statements.length })
  for (const old of replacedIds(file)) if (old !== id && rows.has(old)) await deleteRow(conn, old)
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
      const invalidIndexes = how.transactional ? [] : await invalidIndexesAfter(conn, sql)
      throw new MigrationStepError({
        invalidIndexes,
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
